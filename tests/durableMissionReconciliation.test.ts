/**
 * Generic unknown-outcome reconciliation tests.
 *
 * Concurrency, crash recovery and restart replay are proven with real child
 * processes. Anything provable in-process (classification, corruption, path
 * safety, redaction) uses the in-process reconciler directly.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createDurableIdempotencyStore } from '../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../src/durableMissionRunLedger.js';
import {
  RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION,
  RuntimeMissionReconciliationError,
  createDurableMissionReconciler,
} from '../src/durableMissionReconciliation.js';
import {
  RUNTIME_RECONCILIATION_MAX_LIMIT,
  classifyReconciliationCandidate,
  createReconciliationObservationToken,
  validateReconciliationDecision,
  type RuntimeMissionReconciler,
  type RuntimeReconciliationDecision,
} from '../src/missionReconciliation.js';
import type {
  RuntimeMissionRunEventType,
  RuntimeMissionRunLedger,
} from '../src/missionRunLedger.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionIdempotencyStore,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../src/missions.js';
import type {
  ReconciliationWorkerConfig,
  ReconciliationWorkerReport,
} from './fixtures/reconciliationWorker.js';

const workerPath = fileURLToPath(new URL('./fixtures/reconciliationWorker.js', import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), 'chanter-reconcile-'));
let caseCounter = 0;

after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

interface TestCase {
  stateDir: string;
  effectsDir: string;
  root: string;
}

function newCase(): TestCase {
  const root = join(testRoot, `case-${++caseCounter}`);
  mkdirSync(root, { recursive: true });
  return { root, stateDir: join(root, 'state'), effectsDir: join(root, 'effects') };
}

/** One file per real adapter invocation: the external side-effect count. */
function sideEffectCount(testCase: TestCase): number {
  return existsSync(testCase.effectsDir) ? readdirSync(testCase.effectsDir).length : 0;
}

function missionStateFiles(testCase: TestCase): string[] {
  const dir = join(testCase.stateDir, 'missions');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function reconciliationFiles(testCase: TestCase, bucket: 'pending' | 'resolutions'): string[] {
  const dir = join(testCase.stateDir, 'reconciliation', bucket);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
}

function resolutionPath(testCase: TestCase, resolutionId: string): string {
  const id = createHash('sha256')
    .update(`runtime-reconciliation-resolution-v1 ${resolutionId}`)
    .digest('hex');
  return join(testCase.stateDir, 'reconciliation', 'resolutions', `${id}.json`);
}

function makeMission(overrides: Partial<RuntimeMissionRequest> = {}): RuntimeMissionRequest {
  return {
    missionId: 'mission-reconcile-1',
    product: 'auto_poster',
    action: 'test.durable.write',
    actor: { id: 'tester', kind: 'service' },
    tenant: { userId: 'owner-1', workspaceId: 'workspace-1', accountId: 'account-1' },
    input: { caption: 'hello', provider: 'tiktok' },
    idempotencyKey: 'idem-key-1',
    ...overrides,
  };
}

function makeAuthoritativeResult(missionId: string): RuntimeMissionResult {
  return {
    missionId,
    traceId: missionId,
    product: 'auto_poster',
    action: 'test.durable.write',
    status: 'succeeded',
    output: { reconciled: true, providerPostId: 'post-123' },
    evidence: null,
    warnings: ['Result established by operator reconciliation, not by the runtime adapter.'],
    errors: [],
    policyDecision: null,
    approvalDecision: { required: false, approved: false, approvedBy: null },
    idempotency: { key: 'idem-key-1', outcome: 'first_execution' },
    startedAt: '2026-07-30T00:00:00.000Z',
    completedAt: '2026-07-30T00:00:01.000Z',
    durationMs: 1_000,
  };
}

function makeDecision(
  overrides: Partial<RuntimeReconciliationDecision> & Pick<RuntimeReconciliationDecision, 'kind'>
): RuntimeReconciliationDecision {
  return {
    resolutionId: 'resolution-1',
    missionId: 'mission-reconcile-1',
    observationToken: 'replaced-by-caller',
    actor: { id: 'founder', kind: 'human' },
    authorityRef: 'approval/ops-2026-07-30-001',
    reasonCode: 'PROVIDER_DASHBOARD_CONFIRMED',
    rationale: 'Checked the provider dashboard; the post exists with the expected caption.',
    evidence: [{
      type: 'url',
      label: 'provider dashboard',
      detail: 'https://provider.example/posts/post-123',
    }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Child-process harness
// ---------------------------------------------------------------------------

let workerCounter = 0;

function writeWorkerConfig(
  testCase: TestCase,
  config: Omit<ReconciliationWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>
): { configPath: string; resultFile: string } {
  const id = ++workerCounter;
  const resultFile = join(testCase.root, `result-${id}.json`);
  const configPath = join(testCase.root, `worker-${id}.json`);
  const full: ReconciliationWorkerConfig = {
    ...config,
    stateDir: testCase.stateDir,
    effectsDir: testCase.effectsDir,
    resultFile,
  };
  writeFileSync(configPath, JSON.stringify(full), 'utf8');
  return { configPath, resultFile };
}

function runWorker(
  testCase: TestCase,
  config: Omit<ReconciliationWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>,
  expectExitCode = 0
): ReconciliationWorkerReport | null {
  const { configPath, resultFile } = writeWorkerConfig(testCase, config);
  const outcome = spawnSync(process.execPath, [workerPath, configPath], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (expectExitCode === 0) {
    assert.equal(
      outcome.status,
      0,
      `worker exited with ${outcome.status}: ${outcome.stderr ?? ''}${outcome.stdout ?? ''}`
    );
    return JSON.parse(readFileSync(resultFile, 'utf8')) as ReconciliationWorkerReport;
  }
  // A crash-boundary worker is SIGKILLed, so it writes no result file.
  assert.notEqual(outcome.status, 0, 'expected the worker to be killed at its crash boundary');
  assert.ok(!existsSync(resultFile), 'a killed worker must not have written a result');
  return null;
}

async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${path}`);
    await delay(5);
  }
}

async function waitForSideEffect(testCase: TestCase, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (sideEffectCount(testCase) === 0) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the adapter to start.');
    await delay(5);
  }
}

// ---------------------------------------------------------------------------
// In-process helpers
// ---------------------------------------------------------------------------

function makeLocalAdapter(mode: 'succeed' | 'fail' | 'throw' = 'succeed'): {
  adapter: RuntimeMissionAdapter;
  calls: string[];
} {
  const calls: string[] = [];
  const adapter: RuntimeMissionAdapter = {
    id: 'reconciliation-test-adapter',
    product: 'auto_poster',
    version: '1.0.0',
    actions: [{
      action: 'test.durable.write',
      description: 'performs exactly one recorded external side effect',
      policyActionType: 'write',
      riskLevel: 'medium',
      executionPolicy: 'local_only',
      requiresIdempotencyKey: true,
    }],
    async execute(request) {
      if (mode === 'fail') {
        return {
          ok: false,
          status: 'failed',
          errors: [{ code: 'KNOWN_PRE_SIDE_EFFECT_FAILURE', message: 'refused before any side effect' }],
        };
      }
      calls.push(request.missionId);
      if (mode === 'throw') throw new Error('unknown downstream outcome');
      return { ok: true, output: { echoed: request.action } };
    },
  };
  return { adapter, calls };
}

/** Wraps a real ledger and fails the named transitions, to force incomplete projections. */
function ledgerFailingAt(stateDir: string, failOn: RuntimeMissionRunEventType[]): RuntimeMissionRunLedger {
  const inner = createDurableMissionRunLedger({ stateDir });
  const blocked = new Set(failOn);
  return {
    beginRun(input) {
      const handle = inner.beginRun(input);
      return {
        runId: handle.runId,
        record(transition) {
          if (blocked.has(transition.type)) throw new Error(`injected ledger failure at ${transition.type}`);
          handle.record(transition);
        },
      };
    },
    appendToRun: (runId) => inner.appendToRun(runId),
    getRun: (runId) => inner.getRun(runId),
    listRunsByMission: (missionId) => inner.listRunsByMission(missionId),
    listMissionIds: () => inner.listMissionIds(),
    findExecutionRun: (missionId) => inner.findExecutionRun(missionId),
  };
}

function openReconciler(testCase: TestCase): {
  store: RuntimeMissionIdempotencyStore;
  ledger: RuntimeMissionRunLedger;
  reconciler: RuntimeMissionReconciler;
} {
  const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
  const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
  const reconciler = createDurableMissionReconciler({ stateDir: testCase.stateDir, store, ledger });
  return { store, ledger, reconciler };
}

function types(events: { type: RuntimeMissionRunEventType }[]): RuntimeMissionRunEventType[] {
  return events.map((event) => event.type);
}

/** Result persisted, but the run never reached its terminal transition. */
async function seedCompletedLedgerIncomplete(
  testCase: TestCase,
  mission: RuntimeMissionRequest
): Promise<void> {
  const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
  const { adapter } = makeLocalAdapter();
  const registry = createMissionAdapterRegistry([adapter]);
  const result = await executeMission(mission, {
    registry,
    idempotencyStore: store,
    runLedger: ledgerFailingAt(testCase.stateDir, ['completed']),
  });
  assert.equal(result.status, 'succeeded');
}

/** Claim released before the adapter, but the run is stuck open at `claimed`. */
async function seedReleasedClaimLedgerIncomplete(
  testCase: TestCase,
  mission: RuntimeMissionRequest
): Promise<void> {
  const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
  const { adapter, calls } = makeLocalAdapter();
  const registry = createMissionAdapterRegistry([adapter]);
  const result = await executeMission(mission, {
    registry,
    idempotencyStore: store,
    // Blocking `refused` too stops the abort path from closing the run itself.
    runLedger: ledgerFailingAt(testCase.stateDir, ['adapter_started', 'refused']),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.errors[0]?.code, 'RUNTIME_RUN_LEDGER_UNAVAILABLE');
  assert.equal(calls.length, 0);
}

// ---------------------------------------------------------------------------
// 1. Contract and pure classification
// ---------------------------------------------------------------------------

describe('reconciliation — contract', () => {
  it('exposes the full reconciler interface', () => {
    const testCase = newCase();
    const { reconciler } = openReconciler(testCase);
    for (const method of [
      'listCandidates', 'inspectMission', 'resolve', 'getResolution', 'listResolutionsByMission',
    ] as const) {
      assert.equal(typeof reconciler[method], 'function', `missing ${method}`);
    }
  });

  it('rejects a blank state directory with a typed error', () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => createDurableMissionReconciler({ stateDir: '   ', store, ledger }),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_STATE_DIR_INVALID'
    );
  });

  it('classifies a healthy mission as no candidate at all', () => {
    assert.equal(
      classifyReconciliationCandidate({
        state: { missionId: 'm', completed: null, claim: null },
        runs: [],
      }),
      undefined
    );
  });

  it('derives a token that changes with claim, result and run history', () => {
    const base = {
      missionId: 'm',
      claim: { claimId: 'c1', state: 'unresolved' as const },
      completedResultDigest: null,
      executionRunId: 'r1',
      runEventCount: 5,
    };
    const token = createReconciliationObservationToken(base);
    assert.equal(token, 'c67a72459a5d3f0b714a5b77bb97a0c7d35fa14144bed4bac4e0851e09042f26');
    assert.equal(createReconciliationObservationToken({ ...base }), token);
    assert.equal(
      createReconciliationObservationToken({ ...base, approvalAuthorityBindingHash: null }),
      token,
      'legacy and nonapproval observations retain their exact v1 token'
    );
    for (const mutated of [
      { ...base, claim: { claimId: 'c2', state: 'unresolved' as const } },
      { ...base, claim: { claimId: 'c1', state: 'active' as const } },
      { ...base, completedResultDigest: 'x'.repeat(64) },
      { ...base, runEventCount: 6 },
      { ...base, executionRunId: 'r2' },
      { ...base, approvalAuthorityBindingHash: 'a'.repeat(64) },
    ]) {
      assert.notEqual(createReconciliationObservationToken(mutated), token);
    }
  });

  it('rejects a decision with no actor, authority, reason or evidence', () => {
    const issues = validateReconciliationDecision({
      ...makeDecision({ kind: 'confirm_not_executed' }),
      actor: { id: '  ' },
      authorityRef: '',
      reasonCode: '',
      evidence: [],
    });
    const fields = issues.map((issue) => issue.field);
    for (const field of ['actor.id', 'authorityRef', 'reasonCode', 'evidence']) {
      assert.ok(fields.includes(field), `expected an issue for ${field}, saw ${fields.join(', ')}`);
    }
  });

  it('requires an authoritative succeeded result for confirm_completed only', () => {
    assert.ok(validateReconciliationDecision(
      makeDecision({ kind: 'confirm_completed' })
    ).some((issue) => issue.field === 'result'));

    const wrongStatus = makeAuthoritativeResult('mission-reconcile-1');
    wrongStatus.status = 'failed';
    assert.ok(validateReconciliationDecision(
      makeDecision({ kind: 'confirm_completed', result: wrongStatus })
    ).some((issue) => issue.field === 'result.status'));

    assert.ok(validateReconciliationDecision(
      makeDecision({ kind: 'confirm_not_executed', result: makeAuthoritativeResult('mission-reconcile-1') })
    ).some((issue) => issue.field === 'result'));

    assert.deepEqual(
      validateReconciliationDecision(
        makeDecision({ kind: 'confirm_completed', result: makeAuthoritativeResult('mission-reconcile-1') })
      ),
      []
    );
  });
});

// ---------------------------------------------------------------------------
// 2. A. Read-only candidate discovery
// ---------------------------------------------------------------------------

describe('reconciliation — candidate discovery', () => {
  it('classifies every supported ambiguity and ignores healthy missions', async () => {
    const testCase = newCase();

    // 1. unresolved claim with a side effect
    runWorker(testCase, {
      mode: 'execute',
      mission: makeMission({ missionId: 'mission-a-unresolved', idempotencyKey: 'k-a' }),
      adapterMode: 'throw',
    });
    // 2. completed result, incomplete ledger
    await seedCompletedLedgerIncomplete(
      testCase,
      makeMission({ missionId: 'mission-b-ledger', idempotencyKey: 'k-b' })
    );
    // 3. released pre-adapter claim, incomplete ledger
    await seedReleasedClaimLedgerIncomplete(
      testCase,
      makeMission({ missionId: 'mission-c-released', idempotencyKey: 'k-c' })
    );
    // 4. a perfectly healthy mission
    runWorker(testCase, {
      mode: 'execute',
      mission: makeMission({ missionId: 'mission-d-healthy', idempotencyKey: 'k-d' }),
      adapterMode: 'succeed',
    });
    // 5. a refusal that never took authority
    runWorker(testCase, {
      mode: 'execute',
      mission: makeMission({ missionId: 'mission-e-refused', idempotencyKey: 'k-e' }),
      adapterMode: 'fail',
    });

    const { reconciler } = openReconciler(testCase);
    const candidates = reconciler.listCandidates();
    const byMission = new Map(candidates.map((candidate) => [candidate.missionId, candidate]));

    assert.deepEqual(
      candidates.map((candidate) => candidate.missionId),
      ['mission-a-unresolved', 'mission-b-ledger', 'mission-c-released'],
      'only ambiguous missions are listed, in deterministic mission-id order'
    );

    const unresolved = byMission.get('mission-a-unresolved')!;
    assert.equal(unresolved.category, 'unresolved_execution');
    assert.equal(unresolved.claim?.state, 'unresolved');
    assert.equal(unresolved.runState, 'unresolved');
    assert.equal(unresolved.runTerminal, true);
    assert.ok(unresolved.executionRunId, 'the execution run must be correlated');
    assert.deepEqual(unresolved.supportedDecisions, ['confirm_completed', 'confirm_not_executed']);
    assert.equal(unresolved.binding?.action, 'test.durable.write');
    assert.equal(unresolved.binding?.accountId, 'account-1');

    const ledgerIncomplete = byMission.get('mission-b-ledger')!;
    assert.equal(ledgerIncomplete.category, 'completed_result_ledger_incomplete');
    assert.equal(ledgerIncomplete.claim, null);
    assert.ok(ledgerIncomplete.completed, 'a durable result must be reported');
    assert.deepEqual(ledgerIncomplete.supportedDecisions, ['repair_projection']);

    const released = byMission.get('mission-c-released')!;
    assert.equal(released.category, 'released_claim_ledger_incomplete');
    assert.equal(released.claim, null);
    assert.equal(released.completed, null);
    assert.equal(released.runState, 'claimed');
    assert.deepEqual(released.supportedDecisions, ['repair_projection']);

    // No raw idempotency key anywhere in the read surface.
    const serialized = JSON.stringify(candidates);
    for (const key of ['k-a', 'k-b', 'k-c']) {
      assert.ok(!serialized.includes(`"${key}"`), `raw idempotency key ${key} leaked into a candidate`);
    }
    assert.match(byMission.get('mission-a-unresolved')!.binding!.idempotencyKeyHash, /^[0-9a-f]{64}$/);

    // Deterministic and bounded.
    assert.deepEqual(reconciler.listCandidates(), candidates);
    assert.equal(reconciler.listCandidates({ limit: 2 }).length, 2);
    assert.equal(reconciler.listCandidates({ limit: 0 }).length, 0);
    assert.ok(reconciler.listCandidates({ limit: RUNTIME_RECONCILIATION_MAX_LIMIT + 500 }).length <= 3);
    assert.equal(reconciler.inspectMission('mission-d-healthy'), undefined);
    assert.equal(reconciler.inspectMission('mission-a-unresolved')?.category, 'unresolved_execution');
  });

  it('fails closed when durable state is corrupt', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const claimFile = missionStateFiles(testCase).find((name) => name.endsWith('.claim'))!;
    writeFileSync(join(testCase.stateDir, 'missions', claimFile), '{"schemaVersion":', 'utf8');

    const { reconciler } = openReconciler(testCase);
    assert.throws(() => reconciler.listCandidates());
    assert.throws(() => reconciler.inspectMission('mission-reconcile-1'));
  });
});

// ---------------------------------------------------------------------------
// 3. B. Confirm completed after adapter exception
// ---------------------------------------------------------------------------

describe('reconciliation — confirm completed', () => {
  it('turns an unresolved execution into durable replay truth without touching the adapter', () => {
    const testCase = newCase();
    const mission = makeMission();

    // Process A: adapter writes its side effect, then throws.
    const first = runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' })!;
    assert.equal(first.missionResult?.status, 'failed');
    assert.equal(sideEffectCount(testCase), 1);

    // Process B: read the candidate, then decide.
    const second = runWorker(testCase, {
      mode: 'reconcile',
      useCandidateToken: true,
      decision: makeDecision({
        kind: 'confirm_completed',
        result: makeAuthoritativeResult(mission.missionId),
      }),
    })!;
    assert.equal(second.candidatesBefore[0]?.category, 'unresolved_execution');
    assert.equal(second.outcome?.kind, 'applied');
    assert.equal(second.outcome?.code, null);
    assert.deepEqual(second.candidatesAfter, [], 'the ambiguity is gone');
    assert.equal(sideEffectCount(testCase), 1, 'reconciliation must never invoke the adapter');

    // The claim is retired and the result is authoritative.
    const { store, ledger, reconciler } = openReconciler(testCase);
    const state = store.inspectDurableState!(mission.missionId);
    assert.equal(state.claim, null, 'the exact unresolved claim must be retired');
    assert.equal(state.completed?.result.status, 'succeeded');
    assert.deepEqual(
      state.completed?.result.output,
      { reconciled: true, providerPostId: 'post-123' }
    );

    // The ledger projection is append-only and terminal.
    const run = ledger.findExecutionRun(mission.missionId)!;
    assert.deepEqual(types(run.events), [
      'received', 'claim_acquired', 'adapter_started', 'adapter_threw', 'unresolved',
      'reconciliation_started', 'reconciliation_completed', 'completed',
    ]);
    assert.equal(run.state, 'completed');
    assert.equal(run.terminal, true);
    assert.equal(run.events.at(-1)?.reconciliation?.resolutionId, 'resolution-1');
    assert.equal(run.events.at(-1)?.reconciliation?.decision, 'confirm_completed');

    // Immutable evidence exists and is queryable both ways.
    const record = reconciler.getResolution('resolution-1')!;
    assert.equal(record.outcome, 'applied');
    assert.equal(record.kind, 'confirm_completed');
    assert.equal(record.actor.id, 'founder');
    assert.equal(record.authorityRef, 'approval/ops-2026-07-30-001');
    assert.notEqual(record.beforeFingerprint, record.afterFingerprint);
    assert.match(record.resultDigest!, /^[0-9a-f]{64}$/);
    assert.equal(reconciler.listResolutionsByMission(mission.missionId).length, 1);
    assert.deepEqual(reconciliationFiles(testCase, 'pending'), [], 'exclusivity is released');

    // Process C: a later replay after restart returns the reconciled result.
    const third = runWorker(testCase, { mode: 'execute', mission, adapterMode: 'succeed' })!;
    assert.equal(third.missionResult?.status, 'duplicate');
    assert.deepEqual(third.missionResult?.output, { reconciled: true, providerPostId: 'post-123' });
    assert.equal(sideEffectCount(testCase), 1, 'the adapter must still have run exactly once');
  });

  it('is idempotent when the same resolution is submitted again', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const decision = makeDecision({
      kind: 'confirm_completed',
      result: makeAuthoritativeResult('mission-reconcile-1'),
    });

    const applied = runWorker(testCase, { mode: 'reconcile', useCandidateToken: true, decision })!;
    assert.equal(applied.outcome?.kind, 'applied');

    // The candidate is gone, so a live token cannot be read; the same decision
    // must still resolve to the same truth rather than failing.
    const { reconciler } = openReconciler(testCase);
    const again = reconciler.resolve({ ...decision, observationToken: decision.observationToken });
    assert.equal(again.kind, 'no_op');
    assert.equal(again.record?.resolutionId, 'resolution-1');
    assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1, 'exactly one immutable record');
  });

  it('refuses to reuse one resolution id for a different decision', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const decision = makeDecision({
      kind: 'confirm_completed',
      result: makeAuthoritativeResult('mission-reconcile-1'),
    });
    const applied = runWorker(testCase, { mode: 'reconcile', useCandidateToken: true, decision })!;
    assert.equal(applied.outcome?.kind, 'applied');

    const { reconciler } = openReconciler(testCase);
    const reused = reconciler.resolve({
      ...decision,
      reasonCode: 'A_COMPLETELY_DIFFERENT_REASON',
      observationToken: decision.observationToken,
    });
    assert.equal(reused.kind, 'conflict');
    assert.equal(reused.code, 'RUNTIME_RECONCILIATION_RESOLUTION_ID_REUSED');
    assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1);
  });
});

// ---------------------------------------------------------------------------
// 4. C. Confirm not executed
// ---------------------------------------------------------------------------

describe('reconciliation — confirm not executed', () => {
  it('releases the exact claim and permits one later explicit retry', () => {
    const testCase = newCase();
    const mission = makeMission();

    // The adapter threw *before* dispatching, so no side effect exists.
    runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw_before' });
    assert.equal(sideEffectCount(testCase), 0);

    const before = openReconciler(testCase);
    const candidate = before.reconciler.inspectMission(mission.missionId)!;
    assert.equal(candidate.category, 'unresolved_execution');
    const claimId = candidate.claim!.claimId;

    const reconciled = runWorker(testCase, {
      mode: 'reconcile',
      useCandidateToken: true,
      decision: makeDecision({
        kind: 'confirm_not_executed',
        reasonCode: 'PROVIDER_SHOWS_NO_POST',
        rationale: 'The provider has no record of the request; nothing was dispatched.',
        evidence: [{ type: 'log', label: 'provider audit log', detail: 'no matching request id' }],
      }),
    })!;
    assert.equal(reconciled.outcome?.kind, 'applied');
    assert.equal(sideEffectCount(testCase), 0, 'reconciliation must never invoke the adapter');

    const { store, ledger, reconciler } = openReconciler(testCase);
    assert.equal(store.inspectDurableState!(mission.missionId).claim, null);
    assert.deepEqual(missionStateFiles(testCase), [], 'the mission key is free again');

    const run = ledger.listRunsByMission(mission.missionId)[0]!;
    assert.deepEqual(types(run.events), [
      'received', 'claim_acquired', 'adapter_started', 'adapter_threw', 'unresolved',
      'reconciliation_started', 'reconciliation_released', 'failed_known',
    ]);
    assert.equal(run.state, 'failed');
    assert.equal(run.terminal, true);
    assert.equal(
      ledger.findExecutionRun(mission.missionId),
      undefined,
      'a released run no longer holds execution authority'
    );

    const record = reconciler.getResolution('resolution-1')!;
    assert.equal(record.outcome, 'applied');
    assert.equal(record.claimId, claimId, 'the record names the exact claim it retired');

    // Only now may a corrected mission execute, and exactly once.
    const retried = runWorker(testCase, { mode: 'execute', mission, adapterMode: 'succeed' })!;
    assert.equal(retried.missionResult?.status, 'succeeded');
    assert.equal(sideEffectCount(testCase), 1, 'the total side-effect count is exactly one');

    // Prior history and immutable evidence survive untouched.
    const after = openReconciler(testCase);
    const runs = after.ledger.listRunsByMission(mission.missionId);
    assert.equal(runs.length, 2);
    assert.deepEqual(types(runs[0]!.events), types(run.events));
    assert.equal(after.reconciler.getResolution('resolution-1')?.outcome, 'applied');
  });

  it('refuses when a durable result already exists', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const { reconciler } = openReconciler(testCase);
    const token = reconciler.inspectMission('mission-reconcile-1')!.observationToken;

    // Commit a result first.
    assert.equal(reconciler.resolve(makeDecision({
      kind: 'confirm_completed',
      observationToken: token,
      result: makeAuthoritativeResult('mission-reconcile-1'),
    })).kind, 'applied');

    // The same observation now describes state that no longer exists.
    const late = reconciler.resolve(makeDecision({
      resolutionId: 'resolution-2',
      kind: 'confirm_not_executed',
      observationToken: token,
    }));
    assert.equal(late.kind, 'conflict');
    assert.equal(late.code, 'RUNTIME_RECONCILIATION_STALE_OBSERVATION');
  });
});

// ---------------------------------------------------------------------------
// 5. D. Active claim handling
// ---------------------------------------------------------------------------

describe('reconciliation — active claims', () => {
  it('refuses every decision on an active claim, even with an owner-termination assertion', async () => {
    const testCase = newCase();
    const mission = makeMission();
    const { configPath } = writeWorkerConfig(testCase, {
      mode: 'execute',
      mission,
      adapterMode: 'hang',
    });
    const owner = spawn(process.execPath, [workerPath, configPath], { stdio: 'ignore' });
    const ownerExit = new Promise<void>((resolveExit) => owner.on('exit', () => resolveExit()));

    try {
      await waitForSideEffect(testCase);

      const { store, reconciler } = openReconciler(testCase);
      const candidate = reconciler.inspectMission(mission.missionId)!;
      assert.equal(candidate.category, 'active_execution');
      assert.equal(candidate.claim?.state, 'active');
      assert.deepEqual(candidate.supportedDecisions, [], 'no decision is offered for an active claim');
      assert.match(candidate.warnings.join(' '), /owner-liveness/);

      for (const kind of ['confirm_completed', 'confirm_not_executed'] as const) {
        const outcome = reconciler.resolve(makeDecision({
          resolutionId: `resolution-${kind}`,
          kind,
          observationToken: candidate.observationToken,
          // An unverifiable assertion must not unlock anything.
          ownerTerminated: { asserted: true, evidenceRef: 'ops/ticket-42' },
          ...(kind === 'confirm_completed'
            ? { result: makeAuthoritativeResult(mission.missionId) }
            : {}),
        }));
        assert.equal(outcome.kind, 'conflict');
        assert.equal(outcome.code, 'RUNTIME_RECONCILIATION_ACTIVE_CLAIM_UNSUPPORTED');
        assert.equal(outcome.record, null, 'a refused decision writes no immutable record');
      }

      // Nothing moved, and elapsed time changes nothing.
      const after = store.inspectDurableState!(mission.missionId);
      assert.equal(after.claim?.state, 'active');
      assert.equal(after.claim?.claimId, candidate.claim?.claimId);
      assert.deepEqual(reconciliationFiles(testCase, 'resolutions'), []);
      assert.deepEqual(reconciliationFiles(testCase, 'pending'), []);
      assert.equal(sideEffectCount(testCase), 1);
    } finally {
      owner.kill('SIGKILL');
      await ownerExit;
    }
  });

  it('never retires a claim whose id does not match the observed one', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const { store } = openReconciler(testCase);
    const observed = store.inspectDurableState!('mission-reconcile-1').claim!;

    assert.deepEqual(
      store.retireClaim!({ missionId: 'mission-reconcile-1', claimId: 'not-the-claim', state: 'unresolved' }),
      { kind: 'conflict', reason: 'The durable claim no longer has the observed claim id.' }
    );
    assert.equal(
      store.retireClaim!({ missionId: 'mission-reconcile-1', claimId: observed.claimId, state: 'active' }).kind,
      'conflict',
      'a claim observed as active cannot be retired once it is unresolved'
    );
    assert.ok(store.inspectDurableState!('mission-reconcile-1').claim, 'the claim survives both attempts');

    assert.deepEqual(
      store.retireClaim!({ missionId: 'mission-reconcile-1', claimId: observed.claimId, state: 'unresolved' }),
      { kind: 'applied' }
    );
    assert.equal(
      store.retireClaim!({ missionId: 'mission-reconcile-1', claimId: observed.claimId, state: 'unresolved' }).kind,
      'already_absent',
      'retiring an absent claim is idempotent, not a conflict'
    );
  });
});

// ---------------------------------------------------------------------------
// 6. E + F. Projection repair
// ---------------------------------------------------------------------------

describe('reconciliation — projection repair', () => {
  it('completes an incomplete ledger projection without touching authority state', async () => {
    const testCase = newCase();
    const mission = makeMission();
    await seedCompletedLedgerIncomplete(testCase, mission);

    const { store, ledger, reconciler } = openReconciler(testCase);
    const candidate = reconciler.inspectMission(mission.missionId)!;
    assert.equal(candidate.category, 'completed_result_ledger_incomplete');
    const before = store.inspectDurableState!(mission.missionId);

    const repair = makeDecision({
      kind: 'repair_projection',
      observationToken: candidate.observationToken,
      reasonCode: 'LEDGER_PROJECTION_INCOMPLETE',
      rationale: 'The durable result is committed; only the run history is short.',
      evidence: [{ type: 'note', label: 'durable state', detail: 'completed record present' }],
    });
    const outcome = reconciler.resolve(repair);
    assert.equal(outcome.kind, 'applied');

    const run = ledger.findExecutionRun(mission.missionId)!;
    assert.deepEqual(types(run.events), [
      'received', 'claim_acquired', 'adapter_started', 'adapter_returned', 'result_persisted',
      'projection_repaired', 'completed',
    ]);
    assert.equal(run.state, 'completed');

    // Authority state is untouched.
    const after = store.inspectDurableState!(mission.missionId);
    assert.deepEqual(after.completed?.result, before.completed?.result);
    assert.equal(after.claim, null);
    assert.deepEqual(reconciler.listCandidates(), []);

    // Replay still returns the duplicate, and repeating the repair is a no-op.
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    return executeMission(mission, { registry, idempotencyStore: store, runLedger: ledger })
      .then((replayed) => {
        assert.equal(replayed.status, 'duplicate');
        assert.equal(calls.length, 0);
        const repeated = reconciler.resolve(repair);
        assert.equal(repeated.kind, 'no_op');
        assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1);
        assert.deepEqual(
          types(ledger.getRun(run.runId)!.events),
          types(run.events),
          'a repeated repair must not append a second terminal transition'
        );
      });
  });

  it('closes a released pre-adapter claim truthfully and leaves the mission executable', async () => {
    const testCase = newCase();
    const mission = makeMission();
    await seedReleasedClaimLedgerIncomplete(testCase, mission);

    const { store, ledger, reconciler } = openReconciler(testCase);
    const candidate = reconciler.inspectMission(mission.missionId)!;
    assert.equal(candidate.category, 'released_claim_ledger_incomplete');

    const outcome = reconciler.resolve(makeDecision({
      kind: 'repair_projection',
      observationToken: candidate.observationToken,
      reasonCode: 'PRE_ADAPTER_RUN_NEVER_CLOSED',
      rationale: 'No claim and no result exist, and the run never reached adapter_started.',
      evidence: [{ type: 'note', label: 'durable state', detail: 'no claim, no result' }],
    }));
    assert.equal(outcome.kind, 'applied');
    assert.equal(sideEffectCount(testCase), 0);

    const run = ledger.listRunsByMission(mission.missionId)[0]!;
    assert.deepEqual(types(run.events), [
      'received', 'claim_acquired', 'projection_repaired', 'refused',
    ]);
    assert.equal(run.state, 'refused');
    assert.equal(run.terminal, true);
    assert.equal(ledger.findExecutionRun(mission.missionId), undefined);
    assert.deepEqual(missionStateFiles(testCase), [], 'no claim or result was created');
    assert.deepEqual(reconciler.listCandidates(), []);

    // The mission may now execute, exactly once.
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const executed = await executeMission(mission, {
      registry,
      idempotencyStore: store,
      runLedger: ledger,
    });
    assert.equal(executed.status, 'succeeded');
    assert.equal(calls.length, 1);
    assert.equal(ledger.listRunsByMission(mission.missionId).length, 2);
  });
});

// ---------------------------------------------------------------------------
// 7. G + H. Concurrent reconcilers
// ---------------------------------------------------------------------------

/** Runs two reconcilers in real processes, released on the same instant. */
async function raceReconcilers(
  testCase: TestCase,
  decisions: [RuntimeReconciliationDecision, RuntimeReconciliationDecision]
): Promise<ReconciliationWorkerReport[]> {
  const startFile = join(testCase.root, `start-${++workerCounter}`);
  const specs = decisions.map((decision, index) => {
    const readyFile = join(testCase.root, `ready-${workerCounter}-${index}`);
    const { configPath, resultFile } = writeWorkerConfig(testCase, {
      mode: 'reconcile',
      decision,
      readyFile,
      startFile,
    });
    return { configPath, resultFile, readyFile };
  });

  const children = specs.map((spec) =>
    spawn(process.execPath, [workerPath, spec.configPath], { stdio: 'ignore' })
  );
  const exits = children.map((child) =>
    new Promise<number>((resolveExit, rejectExit) => {
      child.on('exit', (code) => resolveExit(code ?? -1));
      child.on('error', rejectExit);
    })
  );

  await Promise.all(specs.map((spec) => waitForFile(spec.readyFile)));
  writeFileSync(startFile, 'go', 'utf8');

  const codes = await Promise.race([
    Promise.all(exits),
    delay(30_000).then(() => {
      for (const child of children) child.kill('SIGKILL');
      throw new Error('concurrent reconciliation test did not terminate within its bound');
    }),
  ]);
  assert.deepEqual(codes, [0, 0], 'both reconcilers must terminate cleanly');
  return specs.map((spec) => JSON.parse(readFileSync(spec.resultFile, 'utf8')) as ReconciliationWorkerReport);
}

describe('reconciliation — concurrent reconcilers', () => {
  const ROUNDS = 3;

  for (let round = 1; round <= ROUNDS; round += 1) {
    it(`applies the same decision exactly once across two processes (round ${round}/${ROUNDS})`, async () => {
      const testCase = newCase();
      const mission = makeMission();
      runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' });

      const { reconciler } = openReconciler(testCase);
      const token = reconciler.inspectMission(mission.missionId)!.observationToken;
      const decision = makeDecision({
        kind: 'confirm_completed',
        observationToken: token,
        result: makeAuthoritativeResult(mission.missionId),
      });

      const reports = await raceReconcilers(testCase, [decision, { ...decision }]);
      const detail = JSON.stringify(reports.map((report) => ({
        kind: report.outcome?.kind,
        code: report.outcome?.code,
        message: report.outcome?.message,
      })));
      const kinds = reports.map((report) => report.outcome?.kind).sort();
      assert.deepEqual(kinds, ['applied', 'no_op'], `unexpected outcomes: ${detail}`);
      for (const report of reports) {
        assert.equal(report.outcome?.record?.resolutionId, 'resolution-1');
        assert.equal(report.outcome?.record?.outcome, 'applied');
      }

      assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1, 'one immutable resolution identity');
      assert.deepEqual(reconciliationFiles(testCase, 'pending'), []);
      assert.equal(sideEffectCount(testCase), 1, 'no adapter invocation');

      const after = openReconciler(testCase);
      const run = after.ledger.findExecutionRun(mission.missionId)!;
      assert.equal(
        types(run.events).filter((type) => type === 'completed').length,
        1,
        'no duplicate terminal transition'
      );
      assert.deepEqual(types(run.events).slice(-3), [
        'reconciliation_started', 'reconciliation_completed', 'completed',
      ]);
      assert.deepEqual(after.reconciler.listCandidates(), []);
    });

    it(`lets at most one of two conflicting decisions apply (round ${round}/${ROUNDS})`, async () => {
      const testCase = newCase();
      const mission = makeMission();
      runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' });

      const { reconciler } = openReconciler(testCase);
      const token = reconciler.inspectMission(mission.missionId)!.observationToken;

      const reports = await raceReconcilers(testCase, [
        makeDecision({
          resolutionId: 'resolution-completed',
          kind: 'confirm_completed',
          observationToken: token,
          result: makeAuthoritativeResult(mission.missionId),
        }),
        makeDecision({
          resolutionId: 'resolution-not-executed',
          kind: 'confirm_not_executed',
          observationToken: token,
          reasonCode: 'PROVIDER_SHOWS_NO_POST',
        }),
      ]);

      const applied = reports.filter((report) => report.outcome?.kind === 'applied');
      const losers = reports.filter((report) => report.outcome?.kind !== 'applied');
      assert.equal(applied.length, 1, `expected exactly one applied decision, saw ${JSON.stringify(
        reports.map((report) => ({
          kind: report.outcome?.kind,
          code: report.outcome?.code,
          message: report.outcome?.message,
        }))
      )}`);
      assert.equal(losers.length, 1);
      assert.equal(losers[0]!.outcome?.kind, 'conflict');
      assert.ok(
        losers[0]!.outcome?.code === 'RUNTIME_RECONCILIATION_STALE_OBSERVATION'
          || losers[0]!.outcome?.code === 'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
        `unexpected loser code: ${losers[0]!.outcome?.code}`
      );
      assert.equal(losers[0]!.outcome?.record, null, 'a losing decision writes no immutable record');

      assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1);
      assert.deepEqual(reconciliationFiles(testCase, 'pending'), []);
      assert.equal(sideEffectCount(testCase), 1, 'no adapter invocation');

      // Canonical state is internally consistent with whichever decision won.
      const { store, ledger } = openReconciler(testCase);
      const state = store.inspectDurableState!(mission.missionId);
      const run = ledger.listRunsByMission(mission.missionId)[0]!;
      assert.equal(state.claim, null, 'the observed claim is retired either way');
      if (state.completed) {
        assert.deepEqual(types(run.events).slice(-3), [
          'reconciliation_started', 'reconciliation_completed', 'completed',
        ]);
      } else {
        assert.deepEqual(types(run.events).slice(-3), [
          'reconciliation_started', 'reconciliation_released', 'failed_known',
        ]);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 8. I. Stale observation protection
// ---------------------------------------------------------------------------

describe('reconciliation — stale observations', () => {
  it('rejects a decision made about state that has since moved', () => {
    const testCase = newCase();
    const mission = makeMission();
    runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' });

    const { ledger, reconciler } = openReconciler(testCase);
    const staleToken = reconciler.inspectMission(mission.missionId)!.observationToken;

    assert.equal(reconciler.resolve(makeDecision({
      kind: 'confirm_completed',
      observationToken: staleToken,
      result: makeAuthoritativeResult(mission.missionId),
    })).kind, 'applied');

    const runBefore = ledger.findExecutionRun(mission.missionId)!;
    const outcome = reconciler.resolve(makeDecision({
      resolutionId: 'resolution-stale',
      kind: 'confirm_not_executed',
      observationToken: staleToken,
      reasonCode: 'STALE_ATTEMPT',
    }));

    assert.equal(outcome.kind, 'conflict');
    assert.equal(outcome.code, 'RUNTIME_RECONCILIATION_STALE_OBSERVATION');
    assert.equal(outcome.record, null);
    assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1, 'no second record');
    assert.deepEqual(
      types(ledger.getRun(runBefore.runId)!.events),
      types(runBefore.events),
      'no history was overwritten or extended'
    );
    assert.equal(sideEffectCount(testCase), 1);
  });
});

// ---------------------------------------------------------------------------
// 9. J. Reconciliation interruption
// ---------------------------------------------------------------------------

describe('reconciliation — crash recovery', () => {
  const boundaries = [
    'after_decision_intent_before_mutation',
    'after_mutation_before_applied_record',
    'after_applied_record_before_ledger',
  ] as const;

  for (const boundary of boundaries) {
    it(`recovers idempotently after a kill at ${boundary}`, () => {
      const testCase = newCase();
      const mission = makeMission();
      runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' });
      assert.equal(sideEffectCount(testCase), 1);

      const { reconciler } = openReconciler(testCase);
      const token = reconciler.inspectMission(mission.missionId)!.observationToken;
      const decision = makeDecision({
        kind: 'confirm_completed',
        observationToken: token,
        result: makeAuthoritativeResult(mission.missionId),
      });

      // The reconciler is hard-killed mid-flight.
      runWorker(testCase, { mode: 'reconcile', decision, crashAt: boundary }, 137);
      assert.equal(
        reconciliationFiles(testCase, 'pending').length,
        1,
        'the crash must leave its decision intent behind'
      );

      // A brand new process resubmits the same resolution.
      const recovered = runWorker(testCase, { mode: 'reconcile', decision })!;
      assert.ok(
        recovered.outcome?.kind === 'applied' || recovered.outcome?.kind === 'no_op',
        `unexpected recovery outcome: ${recovered.outcome?.kind} ${recovered.outcome?.code}`
      );
      assert.equal(recovered.outcome?.record?.outcome, 'applied');
      assert.deepEqual(reconciliationFiles(testCase, 'pending'), [], 'exclusivity is released');
      assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1, 'one immutable record');
      assert.equal(sideEffectCount(testCase), 1, 'recovery must never invoke the adapter');

      const { store, ledger, reconciler: after } = openReconciler(testCase);
      assert.equal(store.inspectDurableState!(mission.missionId).claim, null);
      assert.equal(store.inspectDurableState!(mission.missionId).completed?.result.status, 'succeeded');
      const run = ledger.findExecutionRun(mission.missionId)!;
      assert.deepEqual(types(run.events).slice(-3), [
        'reconciliation_started', 'reconciliation_completed', 'completed',
      ]);
      assert.equal(types(run.events).filter((type) => type === 'completed').length, 1);
      assert.deepEqual(after.listCandidates(), []);
    });
  }

  it('lets an unrelated decision forward-complete a stranded intent, then fails closed', () => {
    const testCase = newCase();
    const mission = makeMission();
    runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' });

    const { reconciler } = openReconciler(testCase);
    const token = reconciler.inspectMission(mission.missionId)!.observationToken;
    const stranded = makeDecision({
      kind: 'confirm_completed',
      observationToken: token,
      result: makeAuthoritativeResult(mission.missionId),
    });
    runWorker(
      testCase,
      { mode: 'reconcile', decision: stranded, crashAt: 'after_decision_intent_before_mutation' },
      137
    );
    assert.equal(reconciliationFiles(testCase, 'pending').length, 1);

    // A different operator submits a different decision for the same candidate.
    const other = runWorker(testCase, {
      mode: 'reconcile',
      decision: makeDecision({
        resolutionId: 'resolution-other',
        kind: 'confirm_not_executed',
        observationToken: token,
        reasonCode: 'SECOND_OPERATOR',
      }),
    })!;
    assert.equal(other.outcome?.kind, 'conflict');
    assert.equal(other.outcome?.code, 'RUNTIME_RECONCILIATION_STALE_OBSERVATION');

    // The stranded decision was completed, not discarded, and it is the only one.
    const after = openReconciler(testCase);
    assert.equal(after.reconciler.getResolution('resolution-1')?.outcome, 'applied');
    assert.equal(after.reconciler.getResolution('resolution-other'), undefined);
    assert.equal(reconciliationFiles(testCase, 'resolutions').length, 1);
    assert.deepEqual(reconciliationFiles(testCase, 'pending'), []);
    assert.equal(sideEffectCount(testCase), 1);
  });
});

// ---------------------------------------------------------------------------
// 10. K. Corruption, path safety and redaction
// ---------------------------------------------------------------------------

describe('reconciliation — integrity, path safety and redaction', () => {
  function seedApplied(testCase: TestCase): void {
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const { reconciler } = openReconciler(testCase);
    const token = reconciler.inspectMission('mission-reconcile-1')!.observationToken;
    assert.equal(reconciler.resolve(makeDecision({
      kind: 'confirm_completed',
      observationToken: token,
      result: makeAuthoritativeResult('mission-reconcile-1'),
    })).kind, 'applied');
  }

  it('fails closed on a malformed reconciliation record', () => {
    const testCase = newCase();
    seedApplied(testCase);
    writeFileSync(resolutionPath(testCase, 'resolution-1'), '{"schemaVersion":', 'utf8');
    const { reconciler } = openReconciler(testCase);
    assert.throws(
      () => reconciler.getResolution('resolution-1'),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_RECORD_MALFORMED'
    );
  });

  it('fails closed when a record was modified after the write', () => {
    const testCase = newCase();
    seedApplied(testCase);
    const path = resolutionPath(testCase, 'resolution-1');
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    record.outcome = 'conflict';
    writeFileSync(path, JSON.stringify(record), 'utf8');
    const { reconciler } = openReconciler(testCase);
    assert.throws(
      () => reconciler.getResolution('resolution-1'),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_RECORD_INTEGRITY_FAILED'
    );
  });

  it('fails closed on an unknown schema version', () => {
    const testCase = newCase();
    seedApplied(testCase);
    const path = resolutionPath(testCase, 'resolution-1');
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    record.schemaVersion = `${RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION}-from-the-future`;
    writeFileSync(path, JSON.stringify(record), 'utf8');
    const { reconciler } = openReconciler(testCase);
    assert.throws(
      () => reconciler.getResolution('resolution-1'),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_RECORD_UNKNOWN_SCHEMA'
    );
  });

  it('fails closed on an oversized record', () => {
    const testCase = newCase();
    seedApplied(testCase);
    writeFileSync(resolutionPath(testCase, 'resolution-1'), 'x'.repeat(8192), 'utf8');
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const reconciler = createDurableMissionReconciler({
      stateDir: testCase.stateDir,
      store,
      ledger,
      maxRecordBytes: 2048,
    });
    assert.throws(
      () => reconciler.getResolution('resolution-1'),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_RECORD_OVERSIZED'
    );
  });

  it('ignores a partial staging file', () => {
    const testCase = newCase();
    seedApplied(testCase);
    writeFileSync(
      join(testCase.stateDir, 'reconciliation', 'resolutions', 'half-written.tmp'),
      '{"schemaVersion"',
      'utf8'
    );
    const { reconciler } = openReconciler(testCase);
    assert.equal(reconciler.getResolution('resolution-1')?.outcome, 'applied');
    assert.equal(reconciler.listResolutionsByMission('mission-reconcile-1').length, 1);
  });

  it('fails closed when a non-regular file is planted at a record path', () => {
    const testCase = newCase();
    seedApplied(testCase);
    const path = resolutionPath(testCase, 'resolution-1');
    rmSync(path);
    mkdirSync(path);
    const { reconciler } = openReconciler(testCase);
    assert.throws(
      () => reconciler.getResolution('resolution-1'),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_NOT_A_FILE'
    );
  });

  it('fails closed when a symbolic link is planted at a record path', () => {
    const testCase = newCase();
    seedApplied(testCase);
    const path = resolutionPath(testCase, 'resolution-1');
    const decoy = join(testCase.root, 'decoy.json');
    writeFileSync(decoy, readFileSync(path, 'utf8'), 'utf8');
    rmSync(path);
    try {
      symlinkSync(decoy, path, 'file');
    } catch {
      // Creating symlinks needs elevation or Developer Mode on Windows.
      return;
    }
    const { reconciler } = openReconciler(testCase);
    assert.throws(
      () => reconciler.getResolution('resolution-1'),
      (error: unknown) =>
        error instanceof RuntimeMissionReconciliationError
        && error.code === 'RUNTIME_RECONCILIATION_SYMLINK'
    );
  });

  it('keeps hostile mission and resolution identifiers inside the state directory', () => {
    const testCase = newCase();
    const hostileMission = '../../../../escaped-mission';
    const hostileResolution = '..\\..\\escaped-resolution';
    runWorker(testCase, {
      mode: 'execute',
      mission: makeMission({ missionId: hostileMission }),
      adapterMode: 'throw',
    });

    const { reconciler } = openReconciler(testCase);
    const candidate = reconciler.inspectMission(hostileMission)!;
    assert.equal(candidate.missionId, hostileMission);
    const outcome = reconciler.resolve(makeDecision({
      resolutionId: hostileResolution,
      kind: 'confirm_completed',
      missionId: hostileMission,
      observationToken: candidate.observationToken,
      result: makeAuthoritativeResult(hostileMission),
    }));
    assert.equal(outcome.kind, 'applied');

    for (const bucket of ['pending', 'resolutions'] as const) {
      for (const name of reconciliationFiles(testCase, bucket)) assert.match(name, /^[0-9a-f]{64}\.json$/);
    }
    assert.ok(!existsSync(join(testCase.stateDir, '..', 'escaped-mission')));
    assert.ok(!existsSync(join(testRoot, 'escaped-resolution')));
    assert.equal(reconciler.getResolution(hostileResolution)?.missionId, hostileMission);
  });

  it('redacts secrets from rationale, evidence and the authoritative result', () => {
    const testCase = newCase();
    const secret = 'sk-live-9f3a2b7c1d8e4f6a0b5c9d2e';
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });

    const { store, reconciler } = openReconciler(testCase);
    const token = reconciler.inspectMission('mission-reconcile-1')!.observationToken;
    const leaky = makeAuthoritativeResult('mission-reconcile-1');
    leaky.output = { apiKey: secret, note: `authorization: Bearer ${secret}` };

    const outcome = reconciler.resolve(makeDecision({
      kind: 'confirm_completed',
      observationToken: token,
      rationale: `Confirmed using api_key=${secret} from the ops console.`,
      evidence: [{ type: 'note', label: 'ops console', detail: `token ${secret}`, source: `bearer ${secret}` }],
      result: leaky,
    }));
    assert.equal(outcome.kind, 'applied');

    const recordBytes = readFileSync(resolutionPath(testCase, 'resolution-1'), 'utf8');
    assert.ok(!recordBytes.includes(secret), 'a secret reached the reconciliation record');
    assert.ok(recordBytes.includes('[REDACTED]'), 'expected the redaction marker');

    // And the committed result was redacted before it became replay truth.
    const persisted = JSON.stringify(store.inspectDurableState!('mission-reconcile-1').completed?.result);
    assert.ok(!persisted.includes(secret), 'a secret reached the durable mission result');

    // The record carries no raw idempotency key either.
    assert.ok(!recordBytes.includes('"idem-key-1"'), 'the raw idempotency key reached the record');
  });

  it('bounds an oversized rationale instead of failing the decision', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'throw' });
    const { reconciler } = openReconciler(testCase);
    const token = reconciler.inspectMission('mission-reconcile-1')!.observationToken;

    // Beyond the envelope's own bound, the decision is rejected outright.
    const rejected = reconciler.resolve(makeDecision({
      kind: 'confirm_completed',
      observationToken: token,
      rationale: 'x'.repeat(9000),
      result: makeAuthoritativeResult('mission-reconcile-1'),
    }));
    assert.equal(rejected.kind, 'invalid');
    assert.equal(rejected.code, 'RUNTIME_RECONCILIATION_INVALID_DECISION');
    assert.deepEqual(reconciliationFiles(testCase, 'resolutions'), []);
    assert.deepEqual(reconciliationFiles(testCase, 'pending'), []);
  });

  it('reconciles independent missions without interference', async () => {
    const testCase = newCase();
    const missions = [1, 2, 3].map((n) => makeMission({
      missionId: `mission-parallel-${n}`,
      idempotencyKey: `idem-parallel-${n}`,
      input: { caption: `hello-${n}`, provider: 'tiktok' },
    }));
    for (const mission of missions) {
      runWorker(testCase, { mode: 'execute', mission, adapterMode: 'throw' });
    }

    const { store, ledger, reconciler } = openReconciler(testCase);
    assert.equal(reconciler.listCandidates().length, 3);

    const outcomes = missions.map((mission, index) => reconciler.resolve(makeDecision({
      resolutionId: `resolution-parallel-${index}`,
      kind: index === 0 ? 'confirm_not_executed' : 'confirm_completed',
      missionId: mission.missionId,
      observationToken: reconciler.inspectMission(mission.missionId)!.observationToken,
      ...(index === 0 ? {} : { result: makeAuthoritativeResult(mission.missionId) }),
    })));
    assert.deepEqual(outcomes.map((outcome) => outcome.kind), ['applied', 'applied', 'applied']);

    assert.deepEqual(reconciler.listCandidates(), []);
    assert.equal(store.inspectDurableState!('mission-parallel-1').completed, null);
    assert.equal(store.inspectDurableState!('mission-parallel-2').completed?.result.status, 'succeeded');
    assert.equal(store.inspectDurableState!('mission-parallel-3').completed?.result.status, 'succeeded');
    assert.equal(ledger.listRunsByMission('mission-parallel-1')[0]!.state, 'failed');
    assert.equal(ledger.listRunsByMission('mission-parallel-2')[0]!.state, 'completed');
    assert.equal(reconciliationFiles(testCase, 'resolutions').length, 3);
    assert.equal(sideEffectCount(testCase), 3, 'one side effect per mission, none added');
    await Promise.resolve();
  });
});

// ---------------------------------------------------------------------------
// 11. L. Compatibility
// ---------------------------------------------------------------------------

describe('reconciliation — compatibility', () => {
  it('changes nothing about mission execution when no reconciler is configured', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: store,
      runLedger: ledger,
    });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.warnings, []);
    assert.equal(calls.length, 1);
    assert.deepEqual(
      readdirSync(testCase.stateDir).sort(),
      ['approval-evidence', 'missions', 'run-index', 'runs'],
      'no reconciliation state is created until a reconciler is used'
    );
  });

  it('reports a store without the reconciliation seam instead of reconciling weakly', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const bare: RuntimeMissionIdempotencyStore = {
      getByMissionId: () => undefined,
      set: () => undefined,
    };
    const reconciler = createDurableMissionReconciler({ stateDir: testCase.stateDir, store: bare, ledger });
    const outcome = reconciler.resolve(makeDecision({
      kind: 'confirm_not_executed',
      observationToken: 'anything',
    }));
    assert.equal(outcome.kind, 'invalid');
    assert.equal(outcome.code, 'RUNTIME_RECONCILIATION_STORE_UNSUPPORTED');
  });

  it('refuses a decision for a mission with nothing ambiguous to resolve', () => {
    const testCase = newCase();
    runWorker(testCase, { mode: 'execute', mission: makeMission(), adapterMode: 'succeed' });
    const { reconciler } = openReconciler(testCase);
    const outcome = reconciler.resolve(makeDecision({
      kind: 'confirm_not_executed',
      observationToken: 'anything',
    }));
    assert.equal(outcome.kind, 'conflict');
    assert.equal(outcome.code, 'RUNTIME_RECONCILIATION_UNKNOWN_MISSION');
    assert.deepEqual(reconciliationFiles(testCase, 'resolutions'), []);
  });
});
