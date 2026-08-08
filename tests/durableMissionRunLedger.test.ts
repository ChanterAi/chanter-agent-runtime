/**
 * Durable Agent Run Ledger tests.
 *
 * Every claim about restart survival or cross-process behavior is proven with
 * real child processes. Two `executeMission` calls inside one Node process
 * would only re-prove the existing in-process coalescing, so they are never
 * used for that purpose.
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
import {
  RUNTIME_MISSION_RUN_LEDGER_SCHEMA_VERSION,
  RuntimeMissionRunLedgerError,
  createDurableMissionRunLedger,
} from '../src/durableMissionRunLedger.js';
import {
  checkMissionRunTransition,
  createMissionRunIdempotencyKeyHash,
  isTerminalMissionRunEvent,
  runStateForMissionRunEvent,
  type RuntimeMissionRun,
  type RuntimeMissionRunApprovalAuthorityRef,
  type RuntimeMissionRunClaimRef,
  type RuntimeMissionRunEventType,
  type RuntimeMissionRunLedger,
  type RuntimeMissionRunScope,
} from '../src/missionRunLedger.js';
import {
  createInMemoryIdempotencyStore,
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
} from '../src/missions.js';
import type {
  DurableRunLedgerWorkerConfig,
  DurableRunLedgerWorkerReport,
} from './fixtures/durableRunLedgerWorker.js';
import { createApprovalAuthorityHarness } from './fixtures/approvalAuthorityHarness.js';

const workerPath = fileURLToPath(new URL('./fixtures/durableRunLedgerWorker.js', import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), 'chanter-run-ledger-'));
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

/** One file per real adapter invocation, so this is the external side-effect count. */
function sideEffectCount(testCase: TestCase): number {
  return existsSync(testCase.effectsDir) ? readdirSync(testCase.effectsDir).length : 0;
}

function missionStateFiles(testCase: TestCase): string[] {
  const dir = join(testCase.stateDir, 'missions');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function runDirs(testCase: TestCase): string[] {
  const dir = join(testCase.stateDir, 'runs');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Mirrors the ledger's own path derivation so tests can reach a single event. */
function hashRunId(runId: string): string {
  return createHash('sha256').update(`runtime-mission-run-v1 ${runId}`).digest('hex');
}

function eventPath(testCase: TestCase, runId: string, fileName: string): string {
  return join(testCase.stateDir, 'runs', hashRunId(runId), fileName);
}

function canonicalTestJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalTestJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalTestJson(item)}`);
  return `{${entries.join(',')}}`;
}

function rewriteSignedEvent(
  path: string,
  mutate: (event: Record<string, unknown>) => void
): void {
  const event = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  mutate(event);
  delete event.digest;
  event.digest = createHash('sha256').update(canonicalTestJson(event)).digest('hex');
  writeFileSync(path, JSON.stringify(event), 'utf8');
}

function types(run: RuntimeMissionRun): RuntimeMissionRunEventType[] {
  return run.events.map((event) => event.type);
}

function makeMission(overrides: Partial<RuntimeMissionRequest> = {}): RuntimeMissionRequest {
  return {
    missionId: 'mission-run-ledger-1',
    product: 'auto_poster',
    action: 'test.durable.write',
    actor: { id: 'tester', kind: 'service' },
    tenant: { userId: 'owner-1', workspaceId: 'workspace-1', accountId: 'account-1' },
    input: { caption: 'hello', provider: 'tiktok' },
    idempotencyKey: 'idem-key-1',
    ...overrides,
  };
}

const SCOPE: RuntimeMissionRunScope = {
  product: 'auto_poster',
  action: 'test.durable.write',
  traceId: 'trace-1',
  actorId: 'tester',
  tenantUserId: 'owner-1',
  workspaceId: 'workspace-1',
  accountId: 'account-1',
  provider: 'tiktok',
};

const APPROVAL_BINDING_HASH = 'b'.repeat(64);

const PENDING_APPROVAL_AUTHORITY: RuntimeMissionRunApprovalAuthorityRef = {
  checkpointId: 'checkpoint-1',
  approvalRequestId: 'approval-request-1',
  manifestHash: 'a'.repeat(64),
  observationHash: null,
  bindingHash: null,
  repositoryId: 'c'.repeat(64),
  expectedHead: 'd'.repeat(40),
  evidenceHash: '1'.repeat(64),
  refusalSignature: null,
};

const APPROVED_APPROVAL_AUTHORITY: RuntimeMissionRunApprovalAuthorityRef = {
  ...PENDING_APPROVAL_AUTHORITY,
  observationHash: 'e'.repeat(64),
  bindingHash: APPROVAL_BINDING_HASH,
  evidenceHash: '2'.repeat(64),
};

const ACCEPTED_APPROVAL_AUTHORITY: RuntimeMissionRunApprovalAuthorityRef = {
  ...APPROVED_APPROVAL_AUTHORITY,
  evidenceHash: '3'.repeat(64),
};

const APPROVAL_CLAIM: RuntimeMissionRunClaimRef = {
  idempotencyKeyHash: createMissionRunIdempotencyKeyHash('approval-idempotency-key'),
  payloadHash: 'f'.repeat(64),
  downstreamOperationType: 'test.durable.write',
  approvalAuthorityBindingHash: APPROVAL_BINDING_HASH,
  claimId: 'claim-approval-1',
};

// ---------------------------------------------------------------------------
// Child-process harness
// ---------------------------------------------------------------------------

let workerCounter = 0;

function writeWorkerConfig(
  testCase: TestCase,
  config: Omit<DurableRunLedgerWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>
): { configPath: string; resultFile: string } {
  const id = ++workerCounter;
  const resultFile = join(testCase.root, `result-${id}.json`);
  const configPath = join(testCase.root, `worker-${id}.json`);
  const full: DurableRunLedgerWorkerConfig = {
    ...config,
    stateDir: testCase.stateDir,
    effectsDir: testCase.effectsDir,
    resultFile,
  };
  writeFileSync(configPath, JSON.stringify(full), 'utf8');
  return { configPath, resultFile };
}

/** Runs one mission in its own real process and returns what that process saw. */
function runWorkerProcess(
  testCase: TestCase,
  config: Omit<DurableRunLedgerWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>
): DurableRunLedgerWorkerReport {
  const { configPath, resultFile } = writeWorkerConfig(testCase, config);
  const outcome = spawnSync(process.execPath, [workerPath, configPath], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(
    outcome.status,
    0,
    `worker exited with ${outcome.status}: ${outcome.stderr ?? ''}${outcome.stdout ?? ''}`
  );
  return JSON.parse(readFileSync(resultFile, 'utf8')) as DurableRunLedgerWorkerReport;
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
// In-process adapter (for non-concurrency behavior)
// ---------------------------------------------------------------------------

function makeLocalAdapter(mode: 'succeed' | 'fail' | 'throw' = 'succeed'): {
  adapter: RuntimeMissionAdapter;
  calls: string[];
} {
  const calls: string[] = [];
  const adapter: RuntimeMissionAdapter = {
    id: 'run-ledger-test-adapter',
    product: 'auto_poster',
    version: '1.0.0',
    actions: [
      {
        action: 'test.durable.write',
        description: 'performs exactly one recorded external side effect',
        policyActionType: 'write',
        riskLevel: 'medium',
        executionPolicy: 'local_only',
        requiresIdempotencyKey: true,
      },
      {
        action: 'test.durable.approve',
        description: 'cannot execute without explicit approval',
        policyActionType: 'write',
        riskLevel: 'high',
        executionPolicy: 'requires_approval',
        requiresIdempotencyKey: true,
      },
      {
        action: 'test.durable.read',
        description: 'a read that carries no idempotency binding',
        policyActionType: 'read',
        riskLevel: 'low',
        executionPolicy: 'local_only',
        requiresIdempotencyKey: false,
      },
    ],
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

// ---------------------------------------------------------------------------
// 1. Contract, exports, and pure state model
// ---------------------------------------------------------------------------

describe('agent run ledger — contract', () => {
  it('exposes the full ledger interface', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    for (const method of ['beginRun', 'getRun', 'listRunsByMission', 'findExecutionRun'] as const) {
      assert.equal(typeof ledger[method], 'function', `missing ${method}`);
    }
  });

  it('rejects a blank state directory with a typed, bounded error', () => {
    assert.throws(
      () => createDurableMissionRunLedger({ stateDir: '  ' }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_STATE_DIR_INVALID'
    );
  });

  it('derives state and terminality from the event vocabulary', () => {
    assert.equal(runStateForMissionRunEvent('adapter_started'), 'executing');
    assert.equal(runStateForMissionRunEvent('claim_blocked'), 'blocked');
    assert.equal(runStateForMissionRunEvent('approval_pending'), 'approval_pending');
    assert.equal(runStateForMissionRunEvent('approval_resume_requested'), 'received');
    assert.equal(runStateForMissionRunEvent('approval_authority_accepted'), 'claimed');
    assert.equal(runStateForMissionRunEvent('approval_authority_refused'), 'claimed');
    assert.equal(isTerminalMissionRunEvent('adapter_started'), false);
    assert.equal(isTerminalMissionRunEvent('approval_pending'), true);
    assert.equal(isTerminalMissionRunEvent('approval_resume_requested'), false);
    assert.equal(isTerminalMissionRunEvent('unresolved'), true);
    assert.equal(isTerminalMissionRunEvent('completed'), true);
  });

  it('refuses to let a claimed run complete before its result is persisted', () => {
    const claimed: RuntimeMissionRunEventType[] = [
      'received', 'claim_acquired', 'adapter_started', 'adapter_returned',
    ];
    assert.match(
      checkMissionRunTransition(claimed, 'completed') ?? '',
      /durable mission result is persisted/
    );
    assert.equal(checkMissionRunTransition(claimed, 'result_persisted'), null);
    assert.equal(
      checkMissionRunTransition([...claimed, 'result_persisted'], 'completed'),
      null
    );
    // A run with no claim has no durable result to wait for.
    assert.equal(
      checkMissionRunTransition(['received', 'adapter_started', 'adapter_returned'], 'completed'),
      null
    );
  });

  it('rejects out-of-order and post-terminal transitions', () => {
    assert.match(checkMissionRunTransition([], 'completed') ?? '', /must be "received"/);
    assert.match(
      checkMissionRunTransition(['received', 'refused'], 'completed') ?? '',
      /terminal/
    );
    assert.match(
      checkMissionRunTransition(['received'], 'result_persisted') ?? '',
      /Invalid mission run transition/
    );
    assert.equal(checkMissionRunTransition(['received'], 'approval_pending'), null);
    assert.match(
      checkMissionRunTransition(['received', 'approval_pending'], 'approval_resume_requested') ?? '',
      /terminal/
    );
    assert.equal(checkMissionRunTransition(['received'], 'approval_resume_requested'), null);
    assert.equal(
      checkMissionRunTransition(
        ['received', 'approval_resume_requested', 'claim_acquired'],
        'approval_authority_accepted'
      ),
      null
    );
    assert.equal(
      checkMissionRunTransition(
        [
          'received',
          'approval_resume_requested',
          'claim_acquired',
          'approval_authority_refused',
        ],
        'unresolved'
      ),
      null
    );
  });

  it('never persists the raw idempotency key, only a domain-separated digest', () => {
    const hash = createMissionRunIdempotencyKeyHash('idem-key-1');
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.notEqual(hash, createMissionRunIdempotencyKeyHash('idem-key-2'));
    assert.equal(hash, createMissionRunIdempotencyKeyHash('idem-key-1'));
  });
});

describe('agent run ledger - persisted approval authority', () => {
  it('persists a terminal pending checkpoint without treating it as execution', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-pending', scope: SCOPE });
    handle.record({
      type: 'approval_pending',
      approvalAuthority: PENDING_APPROVAL_AUTHORITY,
    });

    const reopened = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const run = reopened.getRun(handle.runId)!;
    assert.deepEqual(types(run), ['received', 'approval_pending']);
    assert.equal(run.state, 'approval_pending');
    assert.equal(run.terminal, true);
    assert.equal(run.execution, false);
    assert.deepEqual(run.events[1]?.approvalAuthority, PENDING_APPROVAL_AUTHORITY);
    assert.equal(reopened.findExecutionRun('mission-approval-pending'), undefined);
  });

  it('persists a restart-readable bound resume and counts execution only after claim acquisition', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-accepted', scope: SCOPE });
    handle.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    assert.equal(ledger.getRun(handle.runId)?.execution, false);
    assert.equal(ledger.findExecutionRun('mission-approval-accepted'), undefined);

    handle.record({
      type: 'claim_acquired',
      claim: APPROVAL_CLAIM,
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({
      type: 'approval_authority_accepted',
      claim: APPROVAL_CLAIM,
      approvalAuthority: ACCEPTED_APPROVAL_AUTHORITY,
    });

    const reopened = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const run = reopened.getRun(handle.runId)!;
    assert.deepEqual(types(run), [
      'received',
      'approval_resume_requested',
      'claim_acquired',
      'approval_authority_accepted',
    ]);
    assert.equal(run.state, 'claimed');
    assert.equal(run.terminal, false);
    assert.equal(run.execution, true);
    assert.equal(
      run.events[2]?.claim?.approvalAuthorityBindingHash,
      APPROVAL_BINDING_HASH
    );
    assert.deepEqual(run.events[3]?.approvalAuthority, ACCEPTED_APPROVAL_AUTHORITY);
    assert.equal(reopened.findExecutionRun('mission-approval-accepted')?.runId, handle.runId);
  });

  it('requires accepted authority immediately before a bound adapter start', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const orphaned = ledger.beginRun({ missionId: 'mission-approval-orphaned-claim', scope: SCOPE });
    assert.throws(
      () => orphaned.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
    );

    const handle = ledger.beginRun({ missionId: 'mission-approval-guard-required', scope: SCOPE });
    handle.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    assert.throws(
      () => handle.record({ type: 'adapter_started', claim: APPROVAL_CLAIM }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
    );
    for (const approvalAuthority of [
      { ...ACCEPTED_APPROVAL_AUTHORITY, checkpointId: 'substituted-checkpoint' },
      { ...ACCEPTED_APPROVAL_AUTHORITY, approvalRequestId: 'substituted-request' },
      { ...ACCEPTED_APPROVAL_AUTHORITY, manifestHash: '5'.repeat(64) },
      { ...ACCEPTED_APPROVAL_AUTHORITY, observationHash: '6'.repeat(64) },
      { ...ACCEPTED_APPROVAL_AUTHORITY, repositoryId: '7'.repeat(64) },
      { ...ACCEPTED_APPROVAL_AUTHORITY, expectedHead: '8'.repeat(40) },
    ]) {
      assert.throws(
        () => handle.record({
          type: 'approval_authority_accepted',
          claim: APPROVAL_CLAIM,
          approvalAuthority,
        }),
        (error: unknown) =>
          error instanceof RuntimeMissionRunLedgerError
          && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
      );
    }
    handle.record({
      type: 'approval_authority_accepted',
      claim: APPROVAL_CLAIM,
      approvalAuthority: ACCEPTED_APPROVAL_AUTHORITY,
    });
    handle.record({ type: 'adapter_started', claim: APPROVAL_CLAIM });
    assert.deepEqual(types(ledger.getRun(handle.runId)!), [
      'received',
      'approval_resume_requested',
      'claim_acquired',
      'approval_authority_accepted',
      'adapter_started',
    ]);

    const nonApprovalClaim: RuntimeMissionRunClaimRef = {
      ...APPROVAL_CLAIM,
      approvalAuthorityBindingHash: null,
      claimId: 'claim-non-approval-1',
    };
    const compatible = ledger.beginRun({ missionId: 'mission-non-approval-compatible', scope: SCOPE });
    compatible.record({ type: 'claim_acquired', claim: nonApprovalClaim });
    compatible.record({ type: 'adapter_started', claim: nonApprovalClaim });
    assert.deepEqual(types(ledger.getRun(compatible.runId)!), [
      'received',
      'claim_acquired',
      'adapter_started',
    ]);
  });

  it('projects a guard refusal and stops counting authority after exact claim release', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-refused', scope: SCOPE });
    const refusal = {
      ...APPROVED_APPROVAL_AUTHORITY,
      evidenceHash: '4'.repeat(64),
      refusalSignature: '4'.repeat(64),
    };
    handle.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({
      type: 'claim_acquired',
      claim: APPROVAL_CLAIM,
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({
      type: 'approval_authority_refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
      detail: { code: 'APPROVAL_HEAD_MISMATCH', message: 'Authority guard refused.' },
    });
    handle.record({
      type: 'refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });

    const run = ledger.getRun(handle.runId)!;
    assert.deepEqual(types(run), [
      'received',
      'approval_resume_requested',
      'claim_acquired',
      'approval_authority_refused',
      'refused',
    ]);
    assert.equal(run.execution, true, 'history truthfully retains that a claim was acquired');
    assert.equal(run.state, 'refused');
    assert.equal(run.events[3]?.approvalAuthority?.refusalSignature, '4'.repeat(64));
    assert.equal(
      ledger.findExecutionRun('mission-approval-refused'),
      undefined,
      'a refused pre-adapter claim no longer holds execution authority'
    );
  });

  it('rejects incomplete or malformed approval projections before publishing them', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-invalid', scope: SCOPE });

    assert.throws(
      () => handle.record({ type: 'approval_pending' }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
    );
    assert.throws(
      () => handle.record({
        type: 'approval_pending',
        approvalAuthority: { ...PENDING_APPROVAL_AUTHORITY, repositoryId: 'NOT-A-HASH' },
      }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_IDENTITY'
    );
    assert.deepEqual(types(ledger.getRun(handle.runId)!), ['received']);
  });

  it('rejects a refusal projection not bound to its exact observation, claim, and evidence', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-refusal-invalid', scope: SCOPE });
    handle.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({
      type: 'claim_acquired',
      claim: APPROVAL_CLAIM,
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    const validRefusal = {
      ...APPROVED_APPROVAL_AUTHORITY,
      evidenceHash: '4'.repeat(64),
      refusalSignature: '4'.repeat(64),
    };
    for (const approvalAuthority of [
      { ...validRefusal, observationHash: null },
      { ...validRefusal, bindingHash: '8'.repeat(64) },
      { ...validRefusal, refusalSignature: '9'.repeat(64) },
      { ...validRefusal, checkpointId: 'substituted-checkpoint' },
    ]) {
      assert.throws(
        () => handle.record({
          type: 'approval_authority_refused',
          claim: APPROVAL_CLAIM,
          approvalAuthority,
        }),
        (error: unknown) =>
          error instanceof RuntimeMissionRunLedgerError
          && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
      );
    }
    assert.deepEqual(types(ledger.getRun(handle.runId)!), [
      'received',
      'approval_resume_requested',
      'claim_acquired',
    ]);
  });

  it('requires refused and unresolved outcomes to preserve the exact authority-refusal tuple', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-refusal-continuity', scope: SCOPE });
    const refusal = {
      ...APPROVED_APPROVAL_AUTHORITY,
      evidenceHash: '4'.repeat(64),
      refusalSignature: '4'.repeat(64),
    };
    handle.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    handle.record({
      type: 'approval_authority_refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });

    assert.throws(
      () => handle.record({ type: 'unresolved' }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
    );
    assert.throws(
      () => handle.record({
        type: 'refused',
        claim: APPROVAL_CLAIM,
        approvalAuthority: {
          ...refusal,
          checkpointId: 'substituted-checkpoint',
          evidenceHash: '7'.repeat(64),
          refusalSignature: '9'.repeat(64),
        },
      }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
    );
    handle.record({
      type: 'refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    assert.equal(ledger.getRun(handle.runId)?.state, 'refused');

    const unresolved = ledger.beginRun({
      missionId: 'mission-approval-refusal-unresolved-continuity',
      scope: SCOPE,
    });
    unresolved.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    unresolved.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    unresolved.record({
      type: 'approval_authority_refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    unresolved.record({
      type: 'unresolved',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    assert.equal(ledger.getRun(unresolved.runId)?.state, 'unresolved');
  });

  it('records exact pre-adapter abandon and known-failure claim-retirement conflicts as unresolved', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });

    const preAdapter = ledger.beginRun({ missionId: 'mission-pre-adapter-abandon', scope: SCOPE });
    preAdapter.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    preAdapter.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    preAdapter.record({
      type: 'unresolved',
      claim: APPROVAL_CLAIM,
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    assert.equal(ledger.getRun(preAdapter.runId)?.state, 'unresolved');

    const accepted = ledger.beginRun({ missionId: 'mission-accepted-pre-adapter-abandon', scope: SCOPE });
    accepted.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    accepted.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    accepted.record({
      type: 'approval_authority_accepted',
      claim: APPROVAL_CLAIM,
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    accepted.record({
      type: 'unresolved',
      claim: APPROVAL_CLAIM,
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    assert.equal(ledger.getRun(accepted.runId)?.state, 'unresolved');

    const nonApprovalClaim = { ...APPROVAL_CLAIM, approvalAuthorityBindingHash: null };
    const knownFailure = ledger.beginRun({ missionId: 'mission-known-failure-retirement', scope: SCOPE });
    knownFailure.record({ type: 'claim_acquired', claim: nonApprovalClaim });
    knownFailure.record({ type: 'adapter_started', claim: nonApprovalClaim });
    knownFailure.record({ type: 'adapter_returned', claim: nonApprovalClaim });
    knownFailure.record({ type: 'unresolved', claim: nonApprovalClaim });
    assert.equal(ledger.getRun(knownFailure.runId)?.state, 'unresolved');
  });

  it('verifies legacy bytes before normalizing absent approval fields to null', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-ledger-legacy', scope: SCOPE });
    handle.record({
      type: 'claim_acquired',
      claim: { ...APPROVAL_CLAIM, approvalAuthorityBindingHash: null },
    });
    const secondEventPath = eventPath(testCase, handle.runId, '000002.json');
    rewriteSignedEvent(secondEventPath, (event) => {
      delete event.approvalAuthority;
      const claim = event.claim as Record<string, unknown>;
      delete claim.approvalAuthorityBindingHash;
    });

    const run = createDurableMissionRunLedger({ stateDir: testCase.stateDir }).getRun(handle.runId)!;
    assert.equal(run.events[1]?.approvalAuthority, null);
    assert.equal(run.events[1]?.claim?.approvalAuthorityBindingHash, null);
  });

  it('fails closed on a correctly re-signed but malformed approval authority reference', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-corrupt', scope: SCOPE });
    handle.record({
      type: 'approval_pending',
      approvalAuthority: PENDING_APPROVAL_AUTHORITY,
    });
    rewriteSignedEvent(eventPath(testCase, handle.runId, '000002.json'), (event) => {
      const authority = event.approvalAuthority as Record<string, unknown>;
      authority.repositoryId = 'not-a-content-derived-repository-id';
    });

    const reopened = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => reopened.getRun(handle.runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_MALFORMED'
    );
  });

  it('fails closed on correctly re-signed approval continuity substitutions', () => {
    const acceptedCase = newCase();
    const acceptedLedger = createDurableMissionRunLedger({ stateDir: acceptedCase.stateDir });
    const accepted = acceptedLedger.beginRun({
      missionId: 'mission-approval-substituted-history',
      scope: SCOPE,
    });
    accepted.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    accepted.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    accepted.record({
      type: 'approval_authority_accepted',
      claim: APPROVAL_CLAIM,
      approvalAuthority: ACCEPTED_APPROVAL_AUTHORITY,
    });
    rewriteSignedEvent(eventPath(acceptedCase, accepted.runId, '000004.json'), (event) => {
      const authority = event.approvalAuthority as Record<string, unknown>;
      authority.checkpointId = 'substituted-checkpoint';
    });
    assert.throws(
      () => createDurableMissionRunLedger({ stateDir: acceptedCase.stateDir }).getRun(accepted.runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_MALFORMED'
    );

    const unresolvedCase = newCase();
    const unresolvedLedger = createDurableMissionRunLedger({ stateDir: unresolvedCase.stateDir });
    const unresolved = unresolvedLedger.beginRun({
      missionId: 'mission-approval-unresolved-history',
      scope: SCOPE,
    });
    const refusal = {
      ...APPROVED_APPROVAL_AUTHORITY,
      evidenceHash: '4'.repeat(64),
      refusalSignature: '4'.repeat(64),
    };
    unresolved.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    unresolved.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    unresolved.record({
      type: 'approval_authority_refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    unresolved.record({
      type: 'unresolved',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    rewriteSignedEvent(eventPath(unresolvedCase, unresolved.runId, '000005.json'), (event) => {
      event.claim = null;
      event.approvalAuthority = null;
    });
    assert.throws(
      () => createDurableMissionRunLedger({ stateDir: unresolvedCase.stateDir }).getRun(unresolved.runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_MALFORMED'
    );
  });

  it('fails closed on a correctly re-signed but impossible persisted transition', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-approval-impossible-history', scope: SCOPE });
    const refusal = {
      ...APPROVED_APPROVAL_AUTHORITY,
      evidenceHash: '4'.repeat(64),
      refusalSignature: '4'.repeat(64),
    };
    handle.record({
      type: 'approval_resume_requested',
      approvalAuthority: APPROVED_APPROVAL_AUTHORITY,
    });
    handle.record({ type: 'claim_acquired', claim: APPROVAL_CLAIM });
    handle.record({
      type: 'approval_authority_refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    handle.record({
      type: 'refused',
      claim: APPROVAL_CLAIM,
      approvalAuthority: refusal,
    });
    rewriteSignedEvent(eventPath(testCase, handle.runId, '000005.json'), (event) => {
      event.type = 'adapter_started';
    });

    const reopened = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => reopened.getRun(handle.runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_MALFORMED'
    );
  });
});

// ---------------------------------------------------------------------------
// 2. A. Successful run survives restart
// ---------------------------------------------------------------------------

describe('agent run ledger — restart', () => {
  it('keeps the ordered history readable in a later process and replays without re-executing', () => {
    const testCase = newCase();
    const mission = makeMission();

    // Process A.
    const first = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(first.result.status, 'succeeded');
    assert.equal(sideEffectCount(testCase), 1);
    assert.equal(first.runsBefore.length, 0);
    assert.equal(first.runsAfter.length, 1);

    const executionRun = first.runsAfter[0]!;
    assert.equal(executionRun.missionId, mission.missionId);
    assert.equal(executionRun.state, 'completed');
    assert.equal(executionRun.terminal, true);
    assert.equal(executionRun.execution, true);
    assert.deepEqual(types(executionRun), [
      'received',
      'claim_acquired',
      'adapter_started',
      'adapter_returned',
      'result_persisted',
      'completed',
    ]);
    assert.deepEqual(executionRun.events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6]);
    assert.equal(executionRun.scope.action, mission.action);
    assert.equal(executionRun.scope.provider, 'tiktok');
    assert.equal(executionRun.scope.accountId, 'account-1');
    assert.equal(
      executionRun.events[1]?.claim?.idempotencyKeyHash,
      createMissionRunIdempotencyKeyHash('idem-key-1')
    );
    assert.ok(executionRun.events[1]?.claim?.claimId, 'the claim ticket must be referenced');
    assert.equal(executionRun.events.at(-1)?.result?.status, 'succeeded');

    // Process B opens the same durable state after A exited.
    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(second.readError, undefined);
    assert.equal(second.result.status, 'duplicate');
    assert.equal(second.result.idempotency.outcome, 'duplicate');
    assert.equal(
      sideEffectCount(testCase),
      1,
      'the adapter must not run a second time after restart'
    );

    // B read the complete original history before doing anything.
    assert.equal(second.runsBefore.length, 1);
    assert.equal(second.runsBefore[0]?.runId, executionRun.runId);
    assert.deepEqual(types(second.runsBefore[0]!), types(executionRun));

    // B's own run is a replay observation that points at A's execution run.
    assert.equal(second.runsAfter.length, 2);
    const replayRun = second.runsAfter.find((run) => run.runId !== executionRun.runId)!;
    assert.equal(replayRun.state, 'replayed');
    assert.equal(replayRun.terminal, true);
    assert.equal(replayRun.execution, false, 'a replay must never be an execution run');
    assert.deepEqual(types(replayRun), ['received', 'replayed']);
    assert.equal(replayRun.events[1]?.replayedFromRunId, executionRun.runId);

    // The original run is untouched, and exactly one execution run exists.
    const preserved = second.runsAfter.find((run) => run.runId === executionRun.runId)!;
    assert.deepEqual(types(preserved), types(executionRun));
    assert.equal(second.runsAfter.filter((run) => run.execution).length, 1);
  });

  it('is readable by runId from a completely fresh ledger instance', () => {
    const testCase = newCase();
    const report = runWorkerProcess(testCase, { mission: makeMission(), adapterMode: 'succeed' });
    const runId = report.runsAfter[0]!.runId;

    const reopened = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const run = reopened.getRun(runId);
    assert.ok(run, 'expected the run to be readable by its canonical id');
    assert.equal(run.runId, runId);
    assert.equal(run.state, 'completed');
    assert.equal(reopened.findExecutionRun('mission-run-ledger-1')?.runId, runId);
    assert.equal(reopened.getRun('no-such-run'), undefined);
    assert.deepEqual(reopened.listRunsByMission('no-such-mission'), []);
  });
});

// ---------------------------------------------------------------------------
// 3. B. Concurrent execution
// ---------------------------------------------------------------------------

describe('agent run ledger — cross-process concurrency', () => {
  const ROUNDS = 5;

  for (let round = 1; round <= ROUNDS; round += 1) {
    it(`records exactly one execution run when two processes race (round ${round}/${ROUNDS})`, async () => {
      const testCase = newCase();
      const mission = makeMission();
      const startFile = join(testCase.root, 'start');

      const specs = [1, 2].map((n) => {
        const readyFile = join(testCase.root, `ready-${n}`);
        const { configPath, resultFile } = writeWorkerConfig(testCase, {
          mission,
          adapterMode: 'succeed',
          readyFile,
          startFile,
        });
        return { configPath, resultFile, readyFile };
      });

      const children = specs.map((spec) =>
        spawn(process.execPath, [workerPath, spec.configPath], { stdio: 'ignore' })
      );
      const exits = children.map(
        (child) =>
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
          throw new Error('cross-process run ledger test did not terminate within its bound');
        }),
      ]);
      assert.deepEqual(codes, [0, 0], 'both processes must terminate cleanly');

      const reports = specs.map(
        (spec) => JSON.parse(readFileSync(spec.resultFile, 'utf8')) as DurableRunLedgerWorkerReport
      );
      const executed = reports.filter((report) => report.result.status === 'succeeded');
      assert.equal(
        executed.length,
        1,
        `expected exactly one executor, saw ${reports.map((r) => r.result.status).join(', ')}`
      );
      assert.equal(
        sideEffectCount(testCase),
        1,
        'the external side effect must happen exactly once across both processes'
      );

      const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
      const runs = ledger.listRunsByMission(mission.missionId);
      assert.equal(runs.length, 2, 'both processes must be represented');
      const executionRuns = runs.filter((run) => run.execution);
      assert.equal(executionRuns.length, 1, 'the ledger must contain exactly one execution run');
      assert.equal(executionRuns[0]!.state, 'completed');
      assert.equal(ledger.findExecutionRun(mission.missionId)?.runId, executionRuns[0]!.runId);

      // The loser is represented truthfully: it either observed the active
      // claim, or the winner had already finished and it replayed.
      const observer = runs.find((run) => !run.execution)!;
      assert.ok(
        observer.state === 'blocked' || observer.state === 'replayed',
        `unexpected non-executing run state: ${observer.state}`
      );
      assert.equal(observer.terminal, true);
      assert.ok(
        !types(observer).includes('claim_acquired'),
        'an observation run must never show an acquired claim'
      );
      if (observer.state === 'replayed') {
        assert.equal(observer.events.at(-1)?.replayedFromRunId, executionRuns[0]!.runId);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 4. C. Known adapter failure
// ---------------------------------------------------------------------------

describe('agent run ledger — known adapter failure', () => {
  it('records a terminal known failure and lets a corrected retry execute as a new run', () => {
    const testCase = newCase();
    const mission = makeMission();

    const failed = runWorkerProcess(testCase, { mission, adapterMode: 'fail' });
    assert.equal(failed.result.status, 'failed');
    assert.equal(failed.result.errors[0]?.code, 'KNOWN_PRE_SIDE_EFFECT_FAILURE');
    assert.equal(sideEffectCount(testCase), 0);
    assert.deepEqual(
      missionStateFiles(testCase),
      [],
      'a known failure must release the claim and not consume the mission key'
    );

    const failedRun = failed.runsAfter[0]!;
    assert.equal(failedRun.state, 'failed');
    assert.equal(failedRun.terminal, true);
    assert.equal(failedRun.execution, true);
    assert.deepEqual(types(failedRun), [
      'received', 'claim_acquired', 'adapter_started', 'adapter_returned', 'failed_known',
    ]);
    assert.equal(failedRun.events.at(-1)?.detail?.code, 'KNOWN_PRE_SIDE_EFFECT_FAILURE');

    // Repository semantics release the claim after a known failure, so the
    // corrected retry is a genuinely new execution and gets a new run identity.
    const retried = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(retried.result.status, 'succeeded');
    assert.equal(sideEffectCount(testCase), 1);
    assert.equal(retried.runsAfter.length, 2);

    const retryRun = retried.runsAfter.find((run) => run.runId !== failedRun.runId)!;
    assert.notEqual(retryRun.runId, failedRun.runId, 'a new real execution needs a new run identity');
    assert.equal(retryRun.state, 'completed');

    // No history was overwritten.
    const preserved = retried.runsAfter.find((run) => run.runId === failedRun.runId)!;
    assert.deepEqual(types(preserved), types(failedRun));
    assert.equal(preserved.state, 'failed');
  });
});

// ---------------------------------------------------------------------------
// 5. D. Adapter exception
// ---------------------------------------------------------------------------

describe('agent run ledger — adapter exception', () => {
  it('records an unresolved outcome and never retries it automatically', () => {
    const testCase = newCase();
    const mission = makeMission();

    const thrown = runWorkerProcess(testCase, { mission, adapterMode: 'throw' });
    assert.equal(thrown.result.status, 'failed');
    assert.equal(thrown.result.errors[0]?.code, 'ADAPTER_EXCEPTION');
    assert.equal(sideEffectCount(testCase), 1);

    const unresolvedRun = thrown.runsAfter[0]!;
    assert.equal(unresolvedRun.state, 'unresolved');
    assert.equal(unresolvedRun.terminal, true);
    assert.equal(unresolvedRun.execution, true);
    assert.deepEqual(types(unresolvedRun), [
      'received', 'claim_acquired', 'adapter_started', 'adapter_threw', 'unresolved',
    ]);

    // A later process must not retry, and must not become a second execution.
    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(second.result.status, 'failed');
    assert.equal(second.result.errors[0]?.code, 'RUNTIME_MISSION_OUTCOME_UNRESOLVED');
    assert.equal(
      sideEffectCount(testCase),
      1,
      'an uncertain outcome must never be retried automatically'
    );

    const observer = second.runsAfter.find((run) => run.runId !== unresolvedRun.runId)!;
    assert.equal(observer.state, 'refused');
    assert.equal(observer.execution, false);
    assert.deepEqual(types(observer), ['received', 'refused']);
    assert.equal(second.runsAfter.filter((run) => run.execution).length, 1);
  });
});

// ---------------------------------------------------------------------------
// 6. E. Interrupted process
// ---------------------------------------------------------------------------

describe('agent run ledger — interrupted process', () => {
  it('leaves a discoverable nonterminal run and still blocks re-execution', async () => {
    const testCase = newCase();
    const mission = makeMission();

    const { configPath } = writeWorkerConfig(testCase, { mission, adapterMode: 'hang' });
    const owner = spawn(process.execPath, [workerPath, configPath], { stdio: 'ignore' });
    const ownerExit = new Promise<void>((resolveExit) => owner.on('exit', () => resolveExit()));

    // The side-effect marker proves the claim was acquired and the adapter ran.
    await waitForSideEffect(testCase);
    owner.kill('SIGKILL');
    await ownerExit;

    // A second process opens the same durable state.
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const interrupted = ledger.listRunsByMission(mission.missionId);
    assert.equal(interrupted.length, 1);
    assert.equal(interrupted[0]!.state, 'executing', 'an interrupted run must stay nonterminal');
    assert.equal(interrupted[0]!.terminal, false);
    assert.equal(interrupted[0]!.execution, true);
    assert.deepEqual(types(interrupted[0]!), ['received', 'claim_acquired', 'adapter_started']);
    assert.equal(
      ledger.findExecutionRun(mission.missionId)?.runId,
      interrupted[0]!.runId,
      'the interrupted run still holds execution authority'
    );

    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(second.result.status, 'unavailable');
    assert.equal(second.result.errors[0]?.code, 'RUNTIME_MISSION_CLAIM_ACTIVE');
    assert.equal(
      sideEffectCount(testCase),
      1,
      'a second process must not repeat the side effect of an interrupted mission'
    );

    const blocked = second.runsAfter.find((run) => run.runId !== interrupted[0]!.runId)!;
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.terminal, true);
    assert.equal(blocked.execution, false);
    assert.deepEqual(types(blocked), ['received', 'claim_blocked']);

    // The interrupted run is left exactly as it was found: nothing repaired.
    const stillInterrupted = second.runsAfter.find((run) => run.runId === interrupted[0]!.runId)!;
    assert.equal(stillInterrupted.state, 'executing');
    assert.deepEqual(types(stillInterrupted), ['received', 'claim_acquired', 'adapter_started']);
  });
});

// ---------------------------------------------------------------------------
// 7. F. Failure before execution authority
// ---------------------------------------------------------------------------

describe('agent run ledger — refusals never acquire execution authority', () => {
  async function runLocally(
    testCase: TestCase,
    mission: RuntimeMissionRequest,
    mode: 'succeed' | 'fail' | 'throw' = 'succeed'
  ) {
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter(mode);
    const registry = createMissionAdapterRegistry([adapter]);
    const result = await executeMission(mission, { registry, idempotencyStore: store, runLedger: ledger });
    return { result, calls, ledger };
  }

  it('records a durable pending checkpoint without a claim, then resumes from bound approval', async () => {
    const testCase = newCase();
    const mission = makeMission({ action: 'test.durable.approve' });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const harness = createApprovalAuthorityHarness(testCase.root);
    const operationId = 'auto_poster:test.durable.approve';
    const authority = harness.authorityFor(mission, operationId);
    const result = await executeMission(mission, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });

    assert.equal(result.status, 'approval_required');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_OBSERVATION_MISSING');
    assert.equal(calls.length, 0);
    assert.equal(
      missionStateFiles(testCase).some((name) => name.endsWith('.claim')),
      false,
      'a pending checkpoint must not consume an execution claim'
    );
    assert.equal(
      missionStateFiles(testCase).filter((name) => name.endsWith('.approval-checkpoint')).length,
      1,
      'the immutable checkpoint must survive the pending process boundary'
    );

    const runs = harness.runLedger.listRunsByMission(mission.missionId);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.state, 'approval_pending');
    assert.equal(runs[0]!.terminal, true);
    assert.equal(runs[0]!.execution, false);
    assert.deepEqual(types(runs[0]!), ['received', 'approval_pending']);
    assert.equal(runs[0]!.events[1]?.approvalAuthority?.checkpointId, authority.checkpointId);
    const pendingManifestHash = runs[0]!.events[1]?.approvalAuthority?.manifestHash;
    assert.match(pendingManifestHash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(harness.runLedger.findExecutionRun(mission.missionId), undefined);

    // A separately persisted, content-bound observation resumes the exact checkpoint.
    const approved = await harness.executeApproved(mission, registry, operationId);
    assert.equal(approved.status, 'succeeded');
    assert.equal(calls.length, 1);
    const after = harness.runLedger.listRunsByMission(mission.missionId);
    assert.equal(after.length, 2);
    assert.equal(after.filter((run) => run.execution).length, 1);
    const execution = after.find((run) => run.execution)!;
    assert.deepEqual(types(execution), [
      'received',
      'approval_resume_requested',
      'claim_acquired',
      'approval_authority_accepted',
      'adapter_started',
      'adapter_returned',
      'result_persisted',
      'completed',
    ]);
    assert.equal(execution.events[1]?.approvalAuthority?.manifestHash, pendingManifestHash);
    assert.match(execution.events[3]?.approvalAuthority?.evidenceHash ?? '', /^[0-9a-f]{64}$/);
  });

  it('records a validation refusal and leaves the corrected request executable', async () => {
    const testCase = newCase();
    const mission = makeMission();
    const { result, calls, ledger } = await runLocally(
      testCase,
      { ...mission, idempotencyKey: undefined }
    );
    assert.equal(result.status, 'validation_failed');
    assert.equal(result.errors[0]?.code, 'MISSING_IDEMPOTENCY_KEY');
    assert.equal(calls.length, 0);

    const runs = ledger.listRunsByMission(mission.missionId);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.state, 'refused');
    assert.equal(runs[0]!.events[1]?.detail?.code, 'MISSING_IDEMPOTENCY_KEY');
    assert.deepEqual(missionStateFiles(testCase), []);

    const corrected = await runLocally(testCase, mission);
    assert.equal(corrected.result.status, 'succeeded');
    assert.equal(corrected.calls.length, 1);
  });

  it('records a policy denial without a claim', async () => {
    const testCase = newCase();
    const mission = makeMission({ action: 'test.durable.not_supported' });
    const { result, calls, ledger } = await runLocally(testCase, mission);

    assert.equal(result.status, 'denied');
    assert.equal(result.errors[0]?.code, 'UNSUPPORTED_ACTION');
    assert.equal(calls.length, 0);
    assert.deepEqual(missionStateFiles(testCase), []);

    const runs = ledger.listRunsByMission(mission.missionId);
    assert.equal(runs[0]!.state, 'refused');
    assert.equal(runs[0]!.events[1]?.detail?.code, 'UNSUPPORTED_ACTION');
  });

  it('records no run at all when the envelope has no usable identity', async () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(makeMission({ missionId: '   ' }), { registry, runLedger: ledger });
    assert.equal(result.status, 'validation_failed');
    assert.equal(result.errors[0]?.code, 'MISSING_MISSION_ID');
    assert.equal(calls.length, 0);
    assert.deepEqual(runDirs(testCase), [], 'a request with no identity records no run');
  });

  it('completes a run that carries no idempotency binding without a claim', async () => {
    const testCase = newCase();
    const mission = makeMission({ action: 'test.durable.read', idempotencyKey: undefined });
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const { adapter } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(mission, { registry, runLedger: ledger });
    assert.equal(result.status, 'succeeded');

    const run = ledger.listRunsByMission(mission.missionId)[0]!;
    assert.equal(run.state, 'completed');
    assert.equal(run.execution, false);
    assert.deepEqual(types(run), ['received', 'adapter_started', 'adapter_returned', 'completed']);
    assert.equal(run.events[1]?.claim, null);
  });

  it('records the full claimed lifecycle against an in-memory store too', async () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const { adapter } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: createInMemoryIdempotencyStore(),
      runLedger: ledger,
    });
    assert.equal(result.status, 'succeeded');

    // No claim seam on this store, so no claim_acquired — but the durable
    // result still gates the terminal transition.
    const run = ledger.listRunsByMission('mission-run-ledger-1')[0]!;
    assert.deepEqual(types(run), [
      'received', 'adapter_started', 'adapter_returned', 'result_persisted', 'completed',
    ]);
    assert.equal(run.execution, false);
  });
});

// ---------------------------------------------------------------------------
// 8. G. Corruption, path safety, and redaction
// ---------------------------------------------------------------------------

describe('agent run ledger — integrity and path safety', () => {
  function seed(testCase: TestCase): { runId: string } {
    const report = runWorkerProcess(testCase, { mission: makeMission(), adapterMode: 'succeed' });
    assert.equal(report.result.status, 'succeeded');
    return { runId: report.runsAfter[0]!.runId };
  }

  it('fails closed on a malformed event', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    writeFileSync(eventPath(testCase, runId, '000003.json'), '{"schemaVersion":', 'utf8');

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => ledger.getRun(runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_MALFORMED'
    );
  });

  it('fails closed when an event was modified after the write', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    const path = eventPath(testCase, runId, '000002.json');
    const event = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    (event.scope as Record<string, unknown>).accountId = 'account-attacker';
    writeFileSync(path, JSON.stringify(event), 'utf8');

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => ledger.getRun(runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_INTEGRITY_FAILED'
    );
  });

  it('fails closed on an unknown schema version', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    const path = eventPath(testCase, runId, '000001.json');
    const event = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    event.schemaVersion = `${RUNTIME_MISSION_RUN_LEDGER_SCHEMA_VERSION}-from-the-future`;
    writeFileSync(path, JSON.stringify(event), 'utf8');

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => ledger.getRun(runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_UNKNOWN_SCHEMA'
    );
  });

  it('fails closed on an oversized event', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    writeFileSync(eventPath(testCase, runId, '000001.json'), 'x'.repeat(4096), 'utf8');

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir, maxEventBytes: 1024 });
    assert.throws(
      () => ledger.getRun(runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_RECORD_OVERSIZED'
    );
  });

  it('fails the mission closed rather than executing a run it cannot record', async () => {
    const testCase = newCase();
    // A bound no event can satisfy, so `beginRun` cannot publish anything.
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir, maxEventBytes: 16 });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });

    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: store,
      runLedger: ledger,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_RUN_LEDGER_UNAVAILABLE');
    assert.equal(calls.length, 0, 'an unauditable mission must never reach the adapter');
    assert.deepEqual(missionStateFiles(testCase), [], 'and must never consume a claim');
  });

  it('never accepts a partial temporary file as an event', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    writeFileSync(eventPath(testCase, runId, 'half-written.tmp'), '{"schemaVersion"', 'utf8');

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const run = ledger.getRun(runId);
    assert.equal(run?.state, 'completed');
    assert.equal(run?.events.length, 6);
  });

  it('refuses to overwrite a published event', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-conflict', scope: SCOPE });

    // Something else published sequence 2 first.
    writeFileSync(eventPath(testCase, handle.runId, '000002.json'), '{"planted":true}', 'utf8');
    assert.throws(
      () => handle.record({ type: 'adapter_started' }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_SEQUENCE_CONFLICT'
    );
    assert.equal(
      readFileSync(eventPath(testCase, handle.runId, '000002.json'), 'utf8'),
      '{"planted":true}',
      'the conflicting bytes must be left exactly as they were'
    );
  });

  it('rejects an illegal transition instead of recording it', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const handle = ledger.beginRun({ missionId: 'mission-illegal', scope: SCOPE });
    assert.throws(
      () => handle.record({ type: 'result_persisted' }),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
    );
    assert.deepEqual(types(ledger.getRun(handle.runId)!), ['received']);
  });

  it('refuses to resolve an execution run when two runs hold authority', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    for (const _ of [1, 2]) {
      const handle = ledger.beginRun({ missionId: 'mission-double', scope: SCOPE });
      handle.record({ type: 'claim_acquired' });
      handle.record({ type: 'adapter_started' });
    }
    assert.equal(ledger.listRunsByMission('mission-double').length, 2);
    assert.throws(
      () => ledger.findExecutionRun('mission-double'),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_DUPLICATE_EXECUTION'
    );
  });

  it('cannot be steered outside the state directory by a hostile identifier', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const hostileId = '../../../../escaped-run';
    const handle = ledger.beginRun({
      missionId: hostileId,
      scope: { ...SCOPE, action: '../../evil', accountId: '..\\..\\evil' },
    });
    handle.record({ type: 'refused', detail: { code: 'X', message: 'y' } });

    for (const name of runDirs(testCase)) assert.match(name, /^[0-9a-f]{64}$/);
    for (const name of readdirSync(join(testCase.stateDir, 'run-index'))) {
      assert.match(name, /^[0-9a-f]{64}$/);
    }
    assert.ok(!existsSync(join(testCase.stateDir, '..', 'escaped-run')));
    assert.ok(!existsSync(join(testRoot, 'escaped-run')));
    assert.equal(ledger.listRunsByMission(hostileId)[0]?.missionId, hostileId);
    assert.equal(ledger.getRun(handle.runId)?.state, 'refused');
  });

  it('rejects an empty or oversized run identity', () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    for (const missionId of ['', '   ', 'm'.repeat(513)]) {
      assert.throws(
        () => ledger.beginRun({ missionId, scope: SCOPE }),
        (error: unknown) =>
          error instanceof RuntimeMissionRunLedgerError
          && error.code === 'RUNTIME_RUN_LEDGER_INVALID_IDENTITY'
      );
    }
  });

  it('fails closed when a non-regular file is planted at an event path', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    const target = eventPath(testCase, runId, '000001.json');
    rmSync(target);
    // A directory is the platform-independent stand-in for "not a regular
    // file": unlike a symlink it needs no elevation, and it exercises the same
    // lstat guard that rejects a planted link.
    mkdirSync(target);

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => ledger.getRun(runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_NOT_A_FILE'
    );
  });

  it('fails closed when a symbolic link is planted at an event path', () => {
    const testCase = newCase();
    const { runId } = seed(testCase);
    const target = eventPath(testCase, runId, '000001.json');
    const decoy = join(testCase.root, 'decoy.json');
    writeFileSync(decoy, readFileSync(target, 'utf8'), 'utf8');
    rmSync(target);
    try {
      symlinkSync(decoy, target, 'file');
    } catch {
      // Creating symlinks needs elevation or Developer Mode on Windows. The
      // rejection is only asserted where the platform lets us plant one.
      return;
    }

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    assert.throws(
      () => ledger.getRun(runId),
      (error: unknown) =>
        error instanceof RuntimeMissionRunLedgerError
        && error.code === 'RUNTIME_RUN_LEDGER_SYMLINK'
    );
  });

  it('redacts secrets before they reach a durable event', () => {
    const testCase = newCase();
    const secret = 'sk-live-9f3a2b7c1d8e4f6a0b5c9d2e';
    const report = runWorkerProcess(testCase, {
      mission: makeMission(),
      adapterMode: 'succeed',
      leakSecret: secret,
    });
    assert.equal(report.result.status, 'succeeded');

    const runDir = join(testCase.stateDir, 'runs', hashRunId(report.runsAfter[0]!.runId));
    for (const name of readdirSync(runDir)) {
      const bytes = readFileSync(join(runDir, name), 'utf8');
      assert.ok(!bytes.includes(secret), `a secret reached durable run event ${name}`);
    }
  });

  it('redacts and bounds a hostile adapter failure message', async () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const secret = 'sk-live-1a2b3c4d5e6f7a8b9c0d1e';
    const { adapter } = makeLocalAdapter();
    const loud: RuntimeMissionAdapter = {
      ...adapter,
      async execute() {
        return {
          ok: false,
          status: 'failed',
          errors: [{ code: 'LOUD', message: `api_key=${secret} ${'x'.repeat(9000)}` }],
        };
      },
    };
    const registry = createMissionAdapterRegistry([loud]);
    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: createDurableIdempotencyStore({ stateDir: testCase.stateDir }),
      runLedger: ledger,
    });
    assert.equal(result.status, 'failed');

    const run = ledger.listRunsByMission('mission-run-ledger-1')[0]!;
    const message = run.events.at(-1)!.detail!.message;
    assert.ok(!message.includes(secret), 'the secret survived into the ledger');
    assert.ok(message.includes('[REDACTED]'), 'expected the redaction marker');
    assert.ok(message.endsWith('…[truncated]'), 'expected the message to be bounded');
    assert.ok(message.length <= 1_060);
  });

  it('keeps independent concurrent missions isolated', async () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const missions = [1, 2, 3, 4].map((n) => makeMission({
      missionId: `mission-parallel-${n}`,
      idempotencyKey: `idem-parallel-${n}`,
      input: { caption: `hello-${n}`, provider: 'tiktok' },
    }));
    const results = await Promise.all(missions.map((mission) =>
      executeMission(mission, { registry, idempotencyStore: store, runLedger: ledger })
    ));

    assert.deepEqual(results.map((result) => result.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    assert.equal(calls.length, 4);
    for (const mission of missions) {
      const runs = ledger.listRunsByMission(mission.missionId);
      assert.equal(runs.length, 1, `mission ${mission.missionId} must own exactly one run`);
      assert.equal(runs[0]!.state, 'completed');
      assert.equal(runs[0]!.missionId, mission.missionId);
      assert.deepEqual(types(runs[0]!), [
        'received', 'claim_acquired', 'adapter_started', 'adapter_returned', 'result_persisted', 'completed',
      ]);
    }
  });

  it('shares one state directory with the durable claim store without collision', () => {
    const testCase = newCase();
    seed(testCase);
    const entries = readdirSync(testCase.stateDir).sort();
    assert.deepEqual(entries, ['approval-evidence', 'missions', 'run-index', 'runs']);
  });
});

// ---------------------------------------------------------------------------
// 9. Ledger write failures — ordering against claim and result persistence
// ---------------------------------------------------------------------------

/** Wraps a real ledger and fails exactly one transition, on demand. */
function failingLedgerAt(stateDir: string, failOn: RuntimeMissionRunEventType): RuntimeMissionRunLedger {
  const inner = createDurableMissionRunLedger({ stateDir });
  return {
    beginRun(input) {
      const handle = inner.beginRun(input);
      return {
        runId: handle.runId,
        record(transition) {
          if (transition.type === failOn) throw new Error(`injected ledger failure at ${failOn}`);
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

describe('agent run ledger — write failures', () => {
  it('surrenders the claim and never invokes the adapter when the pre-execution write fails', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: store,
      runLedger: failingLedgerAt(testCase.stateDir, 'adapter_started'),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_RUN_LEDGER_UNAVAILABLE');
    assert.equal(calls.length, 0, 'an unauditable mission must never reach the adapter');
    assert.equal(sideEffectCount(testCase), 0);
    assert.deepEqual(missionStateFiles(testCase), [], 'the claim must be released, not stranded');

    // The aborted run is terminal and truthfully never executed.
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const aborted = ledger.listRunsByMission('mission-run-ledger-1')[0]!;
    assert.equal(aborted.state, 'refused');
    assert.equal(aborted.terminal, true);
    assert.deepEqual(types(aborted), ['received', 'claim_acquired', 'refused']);
    assert.equal(
      ledger.findExecutionRun('mission-run-ledger-1'),
      undefined,
      'a surrendered claim holds no execution authority'
    );

    // The mission identity is still available for a corrected retry.
    const retried = await executeMission(makeMission(), {
      registry,
      idempotencyStore: store,
      runLedger: ledger,
    });
    assert.equal(retried.status, 'succeeded');
    assert.equal(calls.length, 1);
    assert.equal(ledger.listRunsByMission('mission-run-ledger-1').length, 2);
    assert.equal(ledger.findExecutionRun('mission-run-ledger-1')?.state, 'completed');
  });

  it('preserves the completed result when only the final ledger transition fails', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: store,
      runLedger: failingLedgerAt(testCase.stateDir, 'completed'),
    });
    // The side effect landed and its durable result was persisted, so the
    // mission still succeeded — the caller is only warned that the run history
    // is incomplete. Nothing is re-executed.
    assert.equal(result.status, 'succeeded');
    assert.equal(calls.length, 1);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0]!, /could not record "completed"/);

    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const run = ledger.listRunsByMission('mission-run-ledger-1')[0]!;
    assert.deepEqual(types(run), [
      'received', 'claim_acquired', 'adapter_started', 'adapter_returned', 'result_persisted',
    ]);
    assert.equal(run.terminal, false, 'the run stops short of terminal, truthfully');
    assert.ok(store.getByMissionId('mission-run-ledger-1'), 'the durable result must survive');

    // A later attempt replays the persisted result instead of re-executing.
    const replayed = await executeMission(makeMission(), {
      registry,
      idempotencyStore: store,
      runLedger: ledger,
    });
    assert.equal(replayed.status, 'duplicate');
    assert.equal(calls.length, 1, 'a broken ledger transition must never cause a re-execution');
  });
});

// ---------------------------------------------------------------------------
// 10. H. Compatibility — no ledger means no behavior change
// ---------------------------------------------------------------------------

describe('agent run ledger — compatibility', () => {
  it('leaves runtime behavior and durable state identical when no ledger is configured', () => {
    const testCase = newCase();
    const mission = makeMission();

    const first = runWorkerProcess(testCase, { mission, adapterMode: 'succeed', withLedger: false });
    assert.equal(first.result.status, 'succeeded');
    assert.equal(first.result.warnings.length, 0);
    assert.deepEqual(first.runsAfter, []);
    assert.equal(sideEffectCount(testCase), 1);

    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed', withLedger: false });
    assert.equal(second.result.status, 'duplicate');
    assert.equal(sideEffectCount(testCase), 1);

    assert.deepEqual(
      readdirSync(testCase.stateDir).sort(),
      ['approval-evidence', 'missions'],
      'no ledger configured must write no run state at all'
    );
  });

  it('adds no warnings to a successful ledger-backed mission', async () => {
    const testCase = newCase();
    const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
    const { adapter } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const result = await executeMission(makeMission(), {
      registry,
      idempotencyStore: createDurableIdempotencyStore({ stateDir: testCase.stateDir }),
      runLedger: ledger,
    });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.warnings, []);
  });
});
