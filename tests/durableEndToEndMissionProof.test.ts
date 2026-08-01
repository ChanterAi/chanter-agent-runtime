/**
 * Durable end-to-end mission proof.
 *
 * The other durable suites each prove one component in isolation: the claim
 * store, the run ledger, the reconciler. This one proves they compose into a
 * single authority chain, driven only through the public runtime surface:
 *
 *   mission request
 *   -> validation / approval / policy
 *   -> durable execution claim            <- the only authority to enter the adapter
 *   -> adapter side effect
 *   -> durable result + append-only run ledger
 *   -> ambiguous-outcome classification when required
 *   -> explicit evidence-bound reconciliation
 *   -> append-only terminal projection
 *   -> restart
 *   -> durable duplicate replay
 *
 * Every process boundary is a real `node` process over one shared state
 * directory, every side effect is a file written by the adapter itself, and
 * every assertion about durable truth is made against state a *fresh* process
 * read back from disk. Nothing here is mocked, and no proof depends on a sleep.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createDurableIdempotencyStore } from '../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../src/durableMissionRunLedger.js';
import { createDurableMissionReconciler } from '../src/durableMissionReconciliation.js';
import type {
  RuntimeMissionReconciler,
  RuntimeReconciliationCandidate,
  RuntimeReconciliationDecision,
} from '../src/missionReconciliation.js';
import type { RuntimeMissionRun, RuntimeMissionRunEventType } from '../src/missionRunLedger.js';
import {
  createMissionAdapterRegistry,
  type RuntimeMissionAdapter,
  type RuntimeMissionApprovalAuthorityInput,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../src/missions.js';
import type { JsonValue } from '../src/types.js';
import { createApprovalAuthorityHarness } from './fixtures/approvalAuthorityHarness.js';
import {
  createTestApprovalIssuer,
  testTrustedIssuerConfig,
} from './fixtures/approvalIssuerFixture.js';
import type {
  DurableMissionProofReport,
  DurableMissionProofWorkerConfig,
} from './fixtures/durableMissionProofWorker.js';

/**
 * The worker declares the same action. It is imported for types only — the
 * fixture is a program, and importing its module body would run a worker with
 * no config — so this literal is restated here exactly as the other durable
 * suites restate theirs.
 */
const PROOF_ACTION = 'proof.durable.publish';
const PROOF_OPERATION = `auto_poster:${PROOF_ACTION}`;

const workerPath = fileURLToPath(new URL('./fixtures/durableMissionProofWorker.js', import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), 'chanter-e2e-mission-'));
let caseCounter = 0;
let workerCounter = 0;

after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

interface TestCase {
  root: string;
  stateDir: string;
  effectsDir: string;
}

function newCase(): TestCase {
  const root = join(testRoot, `case-${++caseCounter}`);
  mkdirSync(root, { recursive: true });
  return { root, stateDir: join(root, 'state'), effectsDir: join(root, 'effects') };
}

// ---------------------------------------------------------------------------
// Durable artifact readers — verification only, never fabrication
// ---------------------------------------------------------------------------

/** One file per real adapter invocation, across every process: the true count. */
function sideEffectCount(testCase: TestCase): number {
  return existsSync(testCase.effectsDir) ? readdirSync(testCase.effectsDir).length : 0;
}

/**
 * Raw bytes of every durable claim held in the state directory, so "unchanged"
 * can be asserted byte-for-byte rather than by shape.
 *
 * Found by listing, not by recomputing the store's private path derivation: the
 * store's record id is a domain-separated digest whose separator is a NUL byte,
 * and a test that restated that rule would silently look at the wrong path the
 * day it changed. A proof directory holds one mission, so listing is exact.
 */
function claimFileBytes(testCase: TestCase): string[] {
  const dir = join(testCase.stateDir, 'missions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.claim'))
    .sort()
    .map((name) => readFileSync(join(dir, name), 'utf8'));
}

function reconciliationFiles(testCase: TestCase, bucket: 'pending' | 'resolutions'): string[] {
  const dir = join(testCase.stateDir, 'reconciliation', bucket);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
}

// ---------------------------------------------------------------------------
// Run-ledger helpers
// ---------------------------------------------------------------------------

function eventTypes(run: RuntimeMissionRun): RuntimeMissionRunEventType[] {
  return run.events.map((event) => event.type);
}

/** The same rule the ledger uses: `failed` and `refused` gave authority back. */
function executionRuns(runs: RuntimeMissionRun[]): RuntimeMissionRun[] {
  return runs.filter((run) => run.execution && run.state !== 'failed' && run.state !== 'refused');
}

function theExecutionRun(runs: RuntimeMissionRun[]): RuntimeMissionRun {
  const found = executionRuns(runs);
  assert.equal(found.length, 1, `expected exactly one run holding execution authority, saw ${found.length}`);
  return found[0]!;
}

function countEvents(run: RuntimeMissionRun, type: RuntimeMissionRunEventType): number {
  return run.events.filter((event) => event.type === type).length;
}

/** Stable identity of every recorded event, for proving history was not rewritten. */
function eventIdentities(run: RuntimeMissionRun): Array<{ sequence: number; type: string; eventId: string }> {
  return run.events.map((event) => ({ sequence: event.sequence, type: event.type, eventId: event.eventId }));
}

// ---------------------------------------------------------------------------
// Mission / decision builders
// ---------------------------------------------------------------------------

function makeMission(overrides: Partial<RuntimeMissionRequest> = {}): RuntimeMissionRequest {
  return {
    missionId: 'mission-e2e',
    product: 'auto_poster',
    action: PROOF_ACTION,
    actor: { id: 'founder', kind: 'human' },
    tenant: { userId: 'owner-1', workspaceId: 'workspace-1', accountId: 'account-1' },
    input: { caption: 'ship it', provider: 'tiktok' },
    idempotencyKey: 'idem-e2e',
    ...overrides,
  };
}

const approvalPreparationAdapter: RuntimeMissionAdapter = {
  id: 'durable-proof-approval-preparation',
  product: 'auto_poster',
  version: '1.0.0',
  actions: [{
    action: PROOF_ACTION,
    description: 'persists approval authority for the durable proof action',
    policyActionType: 'write',
    riskLevel: 'high',
    executionPolicy: 'publish_guarded',
    requiresIdempotencyKey: true,
  }],
  async execute() {
    throw new Error('Approval preparation must never invoke the adapter.');
  },
};

const approvalPreparationRegistry = createMissionAdapterRegistry([approvalPreparationAdapter]);

function makeAuthoritativeResult(missionId: string, output: JsonValue): RuntimeMissionResult {
  return {
    missionId,
    traceId: missionId,
    product: 'auto_poster',
    action: PROOF_ACTION,
    status: 'succeeded',
    output,
    evidence: null,
    warnings: ['Result established by an authorized operator decision, not by the runtime adapter.'],
    errors: [],
    policyDecision: null,
    approvalDecision: { required: true, approved: true, approvedBy: 'founder' },
    idempotency: { key: 'idem-e2e-b', outcome: 'first_execution' },
    startedAt: '2026-07-31T00:00:00.000Z',
    completedAt: '2026-07-31T00:00:02.000Z',
    durationMs: 2_000,
  };
}

function makeDecision(
  overrides: Partial<RuntimeReconciliationDecision>
    & Pick<RuntimeReconciliationDecision, 'kind' | 'resolutionId' | 'missionId' | 'observationToken'>
): RuntimeReconciliationDecision {
  return {
    actor: { id: 'founder', kind: 'human' },
    authorityRef: 'approval/ops-2026-07-31-001',
    reasonCode: 'PROVIDER_DASHBOARD_CONFIRMED',
    rationale: 'Checked the provider dashboard directly; exactly one operation exists for this mission.',
    evidence: [{
      type: 'url',
      label: 'provider dashboard',
      detail: 'https://provider.example/operations/e2e',
      source: 'operator-console',
    }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Child-process harness
// ---------------------------------------------------------------------------

type WorkerConfig = Omit<DurableMissionProofWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>;

function writeWorkerConfig(testCase: TestCase, config: WorkerConfig): { configPath: string; resultFile: string } {
  const id = ++workerCounter;
  const resultFile = join(testCase.root, `result-${id}.json`);
  const configPath = join(testCase.root, `worker-${id}.json`);
  const full: DurableMissionProofWorkerConfig = {
    ...config,
    stateDir: testCase.stateDir,
    effectsDir: testCase.effectsDir,
    // Only the public half of this process's shared test issuer crosses into
    // the child, so the worker can verify but never issue.
    trustedIssuers: [
      testTrustedIssuerConfig(createTestApprovalIssuer(), [`policy:${PROOF_ACTION}:v1`]),
    ],
    resultFile,
  };
  writeFileSync(configPath, JSON.stringify(full), 'utf8');
  return { configPath, resultFile };
}

/** Runs one worker to completion in its own process and returns what it read back. */
function runWorker(testCase: TestCase, config: WorkerConfig): DurableMissionProofReport {
  const { configPath, resultFile } = writeWorkerConfig(testCase, config);
  const outcome = spawnSync(process.execPath, [workerPath, configPath], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(
    outcome.status,
    0,
    `worker (${config.mode}) exited with ${outcome.status}: ${outcome.stderr ?? ''}${outcome.stdout ?? ''}`
  );
  const report = JSON.parse(readFileSync(resultFile, 'utf8')) as DurableMissionProofReport & { workerError?: string };
  assert.equal(report.workerError, undefined, `worker reported a fatal error: ${report.workerError}`);
  assert.equal(report.error, undefined, `worker could not read durable truth back: ${report.error}`);
  return report;
}

async function preparePersistedApproval(
  testCase: TestCase,
  mission: RuntimeMissionRequest
): Promise<{
  pending: DurableMissionProofReport;
  authority: RuntimeMissionApprovalAuthorityInput;
}> {
  const harness = createApprovalAuthorityHarness(testCase.root);
  const pendingAuthority = harness.authorityFor(mission, PROOF_OPERATION);
  const pending = runWorker(testCase, {
    mode: 'execute',
    adapterMode: 'succeed',
    mission,
    approvalAuthority: pendingAuthority,
  });
  const pendingResult = missionResultOf(pending);
  assert.equal(pendingResult.status, 'approval_required');
  assert.equal(pendingResult.errors[0]?.code, 'RUNTIME_APPROVAL_OBSERVATION_MISSING');
  assert.equal(sideEffectCount(testCase), 0, 'checkpoint persistence must not enter the adapter');
  assert.equal(pending.durableState?.claim, null, 'checkpoint persistence takes no execution claim');
  const authority = await harness.approve(
    mission,
    approvalPreparationRegistry,
    PROOF_OPERATION
  );
  return { pending, authority };
}

/** Starts a worker that is expected to block, so the parent can observe it live. */
function startWorker(testCase: TestCase, config: WorkerConfig): ChildProcess {
  const { configPath } = writeWorkerConfig(testCase, config);
  return spawn(process.execPath, [workerPath, configPath], { stdio: 'ignore' });
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}.`);
    await delay(5);
  }
}

function missionResultOf(report: DurableMissionProofReport): RuntimeMissionResult {
  assert.ok(report.missionResult, 'worker was expected to return a mission result');
  return report.missionResult;
}

function candidateOf(report: DurableMissionProofReport): RuntimeReconciliationCandidate {
  assert.ok(report.candidateAfter, 'worker was expected to observe a reconciliation candidate');
  return report.candidateAfter;
}

// ---------------------------------------------------------------------------
// In-process runtime, for observing a live child
// ---------------------------------------------------------------------------

function openLocalReconciler(testCase: TestCase): RuntimeMissionReconciler {
  const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
  const ledger = createDurableMissionRunLedger({ stateDir: testCase.stateDir });
  return createDurableMissionReconciler({ stateDir: testCase.stateDir, store, ledger });
}

/** The canonical ordered chain from request to durable success. */
const SUCCESSFUL_EXECUTION_CHAIN: RuntimeMissionRunEventType[] = [
  'received',
  'approval_resume_requested',
  'claim_acquired',
  'approval_authority_accepted',
  'adapter_started',
  'adapter_returned',
  'result_persisted',
  'completed',
];

// ---------------------------------------------------------------------------

describe('durable end-to-end mission proof', () => {
  describe('Proof A — normal durable success and restart replay', () => {
    it('carries one mission from gated intent to durable truth and replays it after restart', async () => {
      const testCase = newCase();
      const missionId = 'mission-e2e-a';
      const mission = makeMission({ missionId, idempotencyKey: 'idem-e2e-a' });

      // 1. Envelope validation runs before anything privileged.
      const unkeyed = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'succeed',
        mission: { ...mission, idempotencyKey: undefined },
      });
      assert.equal(missionResultOf(unkeyed).status, 'validation_failed');
      assert.equal(missionResultOf(unkeyed).errors[0]?.code, 'MISSING_IDEMPOTENCY_KEY');
      assert.equal(sideEffectCount(testCase), 0);
      assert.equal(unkeyed.durableState?.claim, null, 'a refused mission must not take execution authority');
      assert.equal(unkeyed.durableState?.completed, null);

      // 2. A worker persists the immutable checkpoint and stops before authority.
      const prepared = await preparePersistedApproval(testCase, mission);
      const unapproved = prepared.pending;
      const unapprovedResult = missionResultOf(unapproved);
      assert.equal(unapprovedResult.status, 'approval_required');
      assert.equal(unapprovedResult.errors[0]?.code, 'RUNTIME_APPROVAL_OBSERVATION_MISSING');
      assert.equal(unapprovedResult.approvalDecision.required, true);
      assert.equal(unapprovedResult.approvalDecision.approved, false);
      assert.equal(sideEffectCount(testCase), 0, 'an unapproved mission must never reach the adapter');
      assert.equal(unapproved.durableState?.claim, null);
      assert.equal(unapproved.durableState?.completed, null);
      const pendingRun = unapproved.runs.find((run) => run.state === 'approval_pending');
      assert.ok(pendingRun, 'the persisted checkpoint has its own terminal pending run');
      assert.deepEqual(eventTypes(pendingRun), ['received', 'approval_pending']);

      // 3. A fresh worker resumes from the separately persisted observation.
      const first = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'succeed',
        mission,
        approvalAuthority: prepared.authority,
      });
      const firstResult = missionResultOf(first);
      assert.equal(firstResult.status, 'succeeded');
      assert.deepEqual(firstResult.warnings, [], 'a clean execution records no ledger warnings');
      assert.equal(firstResult.idempotency.outcome, 'first_execution');
      assert.equal(firstResult.idempotency.key, 'idem-e2e-a');
      assert.equal(firstResult.policyDecision?.allowed, true);
      assert.equal(firstResult.approvalDecision.required, true);
      assert.equal(firstResult.approvalDecision.approved, true);
      assert.equal(firstResult.approvalDecision.approvedBy, 'founder');
      assert.equal(firstResult.approvalDecision.authority?.state, 'approved');
      assert.equal(sideEffectCount(testCase), 1, 'exactly one adapter side effect');
      assert.ok(first.durableState?.completed, 'the authoritative mission result is durable');
      assert.equal(first.durableState?.claim, null, 'the claim is retired by the completed record');

      // The ordered chain is the proof that the claim preceded adapter entry and
      // that success became terminal only after the durable result existed.
      const executionRun = theExecutionRun(first.runs);
      assert.deepEqual(eventTypes(executionRun), SUCCESSFUL_EXECUTION_CHAIN);
      assert.equal(executionRun.terminal, true);
      assert.equal(executionRun.state, 'completed');

      // 4. Restart: a brand-new process over the same state directory.
      const replay = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'succeed',
        mission,
        approvalAuthority: prepared.authority,
      });
      const replayResult = missionResultOf(replay);
      assert.equal(replayResult.status, 'duplicate');
      assert.equal(replayResult.idempotency.outcome, 'duplicate');
      assert.equal(replayResult.idempotency.originalMissionId, missionId);
      assert.deepEqual(replayResult.output, firstResult.output);
      assert.equal(sideEffectCount(testCase), 1, 'replay must not call the adapter');
      assert.notEqual(replay.pid, first.pid, 'the replay must run in a different process');

      // Durable truth as reconstructed by the fresh process.
      assert.deepEqual(
        replay.durableState?.completed?.result,
        firstResult,
        'the durable result is byte-identical after restart'
      );
      assert.equal(replay.durableState?.claim, null, 'no active or unresolved claim remains');
      assert.equal(replay.candidateAfter, null, 'a healthy mission is not a reconciliation candidate');

      // Append-only ledger: four submissions, four runs, one authoritative path.
      assert.equal(replay.runs.length, 4);
      assert.equal(replay.runs.filter((run) => run.state === 'refused').length, 1);
      assert.equal(replay.runs.filter((run) => run.state === 'approval_pending').length, 1);
      const settledExecutionRun = theExecutionRun(replay.runs);
      assert.equal(settledExecutionRun.runId, executionRun.runId);
      assert.deepEqual(eventTypes(settledExecutionRun), SUCCESSFUL_EXECUTION_CHAIN);
      assert.equal(countEvents(settledExecutionRun, 'completed'), 1);

      const replayRun = replay.runs.find((run) => run.state === 'replayed');
      assert.ok(replayRun, 'the replay recorded its own run');
      assert.equal(replayRun.execution, false, 'a replay never acquires execution authority');
      assert.equal(
        replayRun.events[replayRun.events.length - 1]?.replayedFromRunId,
        executionRun.runId,
        'the replay points at the run that actually performed the side effect'
      );
    });
  });

  describe('Proof B — ambiguous side effect, authorized confirm-completed, restart replay', () => {
    it('resolves an unknown outcome with exactly one decision and replays the reconciled result', async () => {
      const testCase = newCase();
      const missionId = 'mission-e2e-b';
      const mission = makeMission({ missionId, idempotencyKey: 'idem-e2e-b' });

      const prepared = await preparePersistedApproval(testCase, mission);

      // 1-3. Process A: authority, exactly one side effect, then loss of contact.
      const ambiguous = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'ambiguous',
        mission,
        approvalAuthority: prepared.authority,
      });
      const ambiguousResult = missionResultOf(ambiguous);
      assert.equal(ambiguousResult.status, 'failed');
      assert.equal(ambiguousResult.errors[0]?.code, 'ADAPTER_EXCEPTION');
      assert.equal(sideEffectCount(testCase), 1, 'side effect before ambiguity: 1');
      assert.equal(ambiguous.durableState?.claim?.state, 'unresolved');
      assert.equal(ambiguous.durableState?.completed, null);
      const ambiguousRun = theExecutionRun(ambiguous.runs);
      assert.deepEqual(eventTypes(ambiguousRun), [
        'received', 'approval_resume_requested', 'claim_acquired',
        'approval_authority_accepted', 'adapter_started', 'adapter_threw', 'unresolved',
      ]);

      // 4. Process B: a fresh process classifies the mission from disk alone.
      const observed = runWorker(testCase, { mode: 'inspect', inspectMissionId: missionId });
      const candidate = candidateOf(observed);
      assert.equal(candidate.category, 'unresolved_execution');
      assert.deepEqual(candidate.supportedDecisions, ['confirm_completed', 'confirm_not_executed']);
      assert.equal(candidate.executionRunId, ambiguousRun.runId);
      assert.equal(candidate.pendingResolutionId, null);
      const observedClaimId = candidate.claim?.claimId;
      assert.ok(observedClaimId);

      // 5. Process C: one explicit, evidence-bound decision against that exact observation.
      const authoritativeOutput: JsonValue = { published: true, providerOperationId: 'op-e2e-b' };
      const decision = makeDecision({
        kind: 'confirm_completed',
        resolutionId: 'resolution-e2e-b',
        missionId,
        observationToken: candidate.observationToken,
        result: makeAuthoritativeResult(missionId, authoritativeOutput),
      });
      const applied = runWorker(testCase, { mode: 'reconcile', decision, inspectMissionId: missionId });
      const appliedOutcome = applied.outcome!;
      assert.equal(appliedOutcome.kind, 'applied');
      assert.equal(appliedOutcome.code, null);

      // 6-8. No adapter, exactly one decision, exactly the observed claim retired.
      assert.equal(sideEffectCount(testCase), 1, 'side effects during reconciliation: 0');
      const record = appliedOutcome.record!;
      assert.equal(record.outcome, 'applied');
      assert.equal(record.kind, 'confirm_completed');
      assert.equal(record.claimId, observedClaimId, 'the retired claim is exactly the observed one');
      assert.equal(record.observationToken, candidate.observationToken);
      assert.equal(record.actor.id, 'founder');
      assert.equal(record.authorityRef, 'approval/ops-2026-07-31-001');
      assert.equal(record.reasonCode, 'PROVIDER_DASHBOARD_CONFIRMED');
      assert.notEqual(record.beforeFingerprint, record.afterFingerprint, 'authority actually moved');
      assert.match(record.resultDigest ?? '', /^[0-9a-f]{64}$/);
      assert.equal(applied.resolutions.length, 1, 'immutable resolution records: exactly 1');
      assert.deepEqual(reconciliationFiles(testCase, 'pending'), [], 'the reconciliation lock was released');

      // 9. The authoritative result is now durable replay truth.
      assert.equal(applied.durableState?.claim, null, 'the exact observed claim is retired');
      assert.deepEqual(applied.durableState?.completed?.result.output, authoritativeOutput);
      const reconciledRun = theExecutionRun(applied.runs);
      assert.deepEqual(eventTypes(reconciledRun), [
        'received', 'approval_resume_requested', 'claim_acquired',
        'approval_authority_accepted', 'adapter_started', 'adapter_threw', 'unresolved',
        'reconciliation_started', 'reconciliation_completed', 'completed',
      ]);
      assert.equal(countEvents(reconciledRun, 'completed'), 1, 'terminal completed transition: exactly 1');

      // Resubmitting the identical decision from another process converges, it
      // does not mutate a second time.
      const repeated = runWorker(testCase, { mode: 'reconcile', decision, inspectMissionId: missionId });
      assert.equal(repeated.outcome?.kind, 'no_op');
      assert.equal(repeated.resolutions.length, 1, 'reconciliation mutations applied: exactly 1');
      assert.equal(countEvents(theExecutionRun(repeated.runs), 'completed'), 1);
      assert.equal(sideEffectCount(testCase), 1);

      // 10-12. Restart and resubmit the original mission.
      const replay = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'succeed',
        mission,
        approvalAuthority: prepared.authority,
      });
      const replayResult = missionResultOf(replay);
      assert.equal(replayResult.status, 'duplicate');
      assert.equal(replayResult.idempotency.outcome, 'duplicate');
      assert.deepEqual(replayResult.output, authoritativeOutput, 'replay carries the reconciled output');
      assert.equal(sideEffectCount(testCase), 1, 'total adapter side effects: exactly 1');
      assert.equal(replay.resolutions.length, 1);
      assert.equal(countEvents(theExecutionRun(replay.runs), 'completed'), 1);
    });
  });

  describe('Proof C — confirm-not-executed and corrected explicit retry', () => {
    it('releases only a provably unexecuted claim and lets one corrected retry execute once', async () => {
      const testCase = newCase();
      const missionId = 'mission-e2e-c';
      const mission = makeMission({ missionId, idempotencyKey: 'idem-e2e-c' });

      const prepared = await preparePersistedApproval(testCase, mission);

      // 1-3. Authority taken, then lost before dispatch: no side effect exists.
      const noDispatch = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'fail_before_dispatch',
        mission,
        approvalAuthority: prepared.authority,
      });
      assert.equal(missionResultOf(noDispatch).status, 'failed');
      assert.equal(missionResultOf(noDispatch).errors[0]?.code, 'ADAPTER_EXCEPTION');
      assert.equal(sideEffectCount(testCase), 0, 'before corrected retry: side effects 0');
      assert.equal(noDispatch.durableState?.claim?.state, 'unresolved');
      const strandedRun = theExecutionRun(noDispatch.runs);
      assert.deepEqual(eventTypes(strandedRun), [
        'received', 'approval_resume_requested', 'claim_acquired',
        'approval_authority_accepted', 'adapter_started', 'adapter_threw', 'unresolved',
      ]);

      // 4. A fresh process classifies it as unresolved.
      const observed = runWorker(testCase, { mode: 'inspect', inspectMissionId: missionId });
      const candidate = candidateOf(observed);
      assert.equal(candidate.category, 'unresolved_execution');
      const observedClaimId = candidate.claim?.claimId;
      assert.ok(observedClaimId);

      // 5-7. One evidence-bound decision against that exact observation.
      const decision = makeDecision({
        kind: 'confirm_not_executed',
        resolutionId: 'resolution-e2e-c',
        missionId,
        observationToken: candidate.observationToken,
        reasonCode: 'PROVIDER_SHOWS_NO_OPERATION',
        rationale: 'The provider dashboard shows no operation for this mission; nothing was dispatched.',
      });
      const released = runWorker(testCase, { mode: 'reconcile', decision, inspectMissionId: missionId });
      assert.equal(released.outcome?.kind, 'applied');
      assert.equal(sideEffectCount(testCase), 0, 'reconciliation invokes no adapter');
      assert.equal(released.outcome?.record?.claimId, observedClaimId);
      assert.equal(released.durableState?.claim, null, 'the exact claim is released');
      assert.equal(released.durableState?.completed, null, 'nothing is published as an authoritative result');

      const reconciledRun = released.runs.find((run) => run.runId === strandedRun.runId)!;
      assert.deepEqual(eventTypes(reconciledRun), [
        'received', 'approval_resume_requested', 'claim_acquired',
        'approval_authority_accepted', 'adapter_started', 'adapter_threw', 'unresolved',
        'reconciliation_started', 'reconciliation_released', 'failed_known',
      ]);
      assert.equal(
        executionRuns(released.runs).length,
        0,
        'the released run is terminally non-authoritative for replay'
      );

      // 8-9. An explicit corrected retry is a real, single execution.
      const retry = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'succeed',
        mission,
        approvalAuthority: prepared.authority,
      });
      const retryResult = missionResultOf(retry);
      assert.equal(retryResult.status, 'succeeded');
      assert.equal(retryResult.idempotency.outcome, 'first_execution');
      assert.equal(sideEffectCount(testCase), 1, 'corrected retry: side effects become 1');
      const retryRun = theExecutionRun(retry.runs);
      assert.notEqual(retryRun.runId, strandedRun.runId, 'the corrected retry is its own run');
      assert.deepEqual(eventTypes(retryRun), SUCCESSFUL_EXECUTION_CHAIN);

      // 10. Replayable after another restart.
      const finalReplay = runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'succeed',
        mission,
        approvalAuthority: prepared.authority,
      });
      assert.equal(missionResultOf(finalReplay).status, 'duplicate');
      assert.deepEqual(missionResultOf(finalReplay).output, retryResult.output);
      assert.equal(sideEffectCount(testCase), 1, 'final restart replay: side effects remain 1');

      // Prior unresolved history and resolution evidence are preserved.
      const preservedRun = finalReplay.runs.find((run) => run.runId === strandedRun.runId)!;
      assert.ok(preservedRun, 'prior unresolved history: preserved');
      assert.ok(eventTypes(preservedRun).includes('adapter_threw'));
      assert.ok(eventTypes(preservedRun).includes('unresolved'));
      assert.equal(finalReplay.resolutions.length, 1, 'resolution evidence: preserved');
      assert.equal(finalReplay.resolutions[0]?.resolutionId, 'resolution-e2e-c');
      assert.equal(finalReplay.resolutions[0]?.kind, 'confirm_not_executed');
    });
  });

  describe('Proof D — stale or conflicting reconciliation fails closed', () => {
    it('refuses a second decision made about state that has already moved', async () => {
      const testCase = newCase();
      const missionId = 'mission-e2e-d';
      const mission = makeMission({ missionId, idempotencyKey: 'idem-e2e-d' });

      const prepared = await preparePersistedApproval(testCase, mission);
      runWorker(testCase, {
        mode: 'execute',
        adapterMode: 'ambiguous',
        mission,
        approvalAuthority: prepared.authority,
      });
      assert.equal(sideEffectCount(testCase), 1);

      // 1. One valid observation token, captured once.
      const observed = runWorker(testCase, { mode: 'inspect', inspectMissionId: missionId });
      const staleToken = candidateOf(observed).observationToken;

      // 2. Resolve the mission with one valid decision.
      const settled = runWorker(testCase, {
        mode: 'reconcile',
        inspectMissionId: missionId,
        decision: makeDecision({
          kind: 'confirm_completed',
          resolutionId: 'resolution-e2e-d-1',
          missionId,
          observationToken: staleToken,
          result: makeAuthoritativeResult(missionId, { published: true, providerOperationId: 'op-e2e-d' }),
        }),
      });
      assert.equal(settled.outcome?.kind, 'applied');
      const settledRun = theExecutionRun(settled.runs);
      const historyBefore = eventIdentities(settledRun);
      const resultBefore = settled.durableState?.completed?.result;
      const resolutionsBefore = reconciliationFiles(testCase, 'resolutions');
      assert.equal(resolutionsBefore.length, 1);

      // 3. A different decision, submitted against that now-stale observation.
      const conflicted = runWorker(testCase, {
        mode: 'reconcile',
        inspectMissionId: missionId,
        useCandidateToken: false,
        decision: makeDecision({
          kind: 'confirm_not_executed',
          resolutionId: 'resolution-e2e-d-2',
          missionId,
          observationToken: staleToken,
          reasonCode: 'OPERATOR_BELIEVES_NOTHING_RAN',
          rationale: 'A second operator reached the opposite conclusion from the same stale observation.',
        }),
      });

      // 4. Typed refusal, and nothing at all changed.
      assert.equal(conflicted.outcome?.kind, 'conflict');
      assert.equal(conflicted.outcome?.code, 'RUNTIME_RECONCILIATION_STALE_OBSERVATION');
      assert.equal(conflicted.outcome?.record, null, 'no second immutable record');
      assert.equal(sideEffectCount(testCase), 1, 'a conflicting decision never invokes the adapter');
      assert.deepEqual(reconciliationFiles(testCase, 'resolutions'), resolutionsBefore);
      assert.equal(conflicted.resolutions.length, 1);
      assert.deepEqual(reconciliationFiles(testCase, 'pending'), [], 'no reconciliation lock was left behind');

      const runAfter = theExecutionRun(conflicted.runs);
      assert.equal(runAfter.runId, settledRun.runId);
      assert.deepEqual(eventIdentities(runAfter), historyBefore, 'no prior event was rewritten or appended');
      assert.deepEqual(
        conflicted.durableState?.completed?.result,
        resultBefore,
        'canonical durable truth is unchanged'
      );
      assert.equal(conflicted.durableState?.claim, null);
    });
  });

  describe('Proof E — active execution remains protected', () => {
    it('refuses every decision while a live process holds the claim inside the adapter', async () => {
      const testCase = newCase();
      const missionId = 'mission-e2e-e';
      const mission = makeMission({ missionId, idempotencyKey: 'idem-e2e-e' });
      const readyFile = join(testCase.root, 'blocked-ready');
      const prepared = await preparePersistedApproval(testCase, mission);

      const blocked = startWorker(testCase, {
        mode: 'execute',
        adapterMode: 'block',
        mission,
        approvalAuthority: prepared.authority,
        readyFile,
      });
      try {
        await waitFor(() => existsSync(readyFile), 'the blocking worker to start');
        // The adapter itself wrote this, so its presence proves adapter entry.
        await waitFor(() => sideEffectCount(testCase) === 1, 'the adapter to perform its side effect');
        await waitFor(() => claimFileBytes(testCase).length === 1, 'the durable claim to be published');

        // 1-2. Inspect while the claim is genuinely held by a live process.
        const reconciler = openLocalReconciler(testCase);
        const candidate = reconciler.inspectMission(missionId);
        assert.ok(candidate, 'an actively executing mission is visible to a reconciler');
        assert.equal(candidate.category, 'active_execution');
        assert.equal(candidate.claim?.state, 'active');
        assert.deepEqual(candidate.supportedDecisions, [], 'no decision is supported for an active claim');

        const claimBefore = claimFileBytes(testCase);
        assert.equal(claimBefore.length, 1);

        // 3-4. Both decisions, including an explicit owner-terminated assertion.
        const completedAttempt = reconciler.resolve(makeDecision({
          kind: 'confirm_completed',
          resolutionId: 'resolution-e2e-e-1',
          missionId,
          observationToken: candidate.observationToken,
          result: makeAuthoritativeResult(missionId, { published: true, providerOperationId: 'op-e2e-e' }),
        }));
        assert.equal(completedAttempt.kind, 'conflict');
        assert.equal(completedAttempt.code, 'RUNTIME_RECONCILIATION_ACTIVE_CLAIM_UNSUPPORTED');
        assert.equal(completedAttempt.record, null);

        const notExecutedAttempt = reconciler.resolve(makeDecision({
          kind: 'confirm_not_executed',
          resolutionId: 'resolution-e2e-e-2',
          missionId,
          observationToken: candidate.observationToken,
          reasonCode: 'OPERATOR_ASSERTS_OWNER_DEAD',
          rationale: 'The operator asserts the owning process is gone; the runtime must not take their word for it.',
          // Supported by the envelope, and deliberately not sufficient authority.
          ownerTerminated: { asserted: true, evidenceRef: 'ops/incident-2026-07-31-e2e' },
        }));
        assert.equal(notExecutedAttempt.kind, 'conflict');
        assert.equal(notExecutedAttempt.code, 'RUNTIME_RECONCILIATION_ACTIVE_CLAIM_UNSUPPORTED');
        assert.equal(notExecutedAttempt.record, null);

        // 5. No corrected retry is allowed while authority is held.
        const retry = runWorker(testCase, {
          mode: 'execute',
          adapterMode: 'succeed',
          mission,
          approvalAuthority: prepared.authority,
        });
        const retryResult = missionResultOf(retry);
        assert.equal(retryResult.status, 'unavailable');
        assert.equal(retryResult.errors[0]?.code, 'RUNTIME_MISSION_CLAIM_ACTIVE');
        const blockedRun = retry.runs.find((run) => run.state === 'blocked');
        assert.ok(blockedRun, 'the refused retry recorded a truthful blocked run');
        assert.equal(blockedRun.execution, false);

        // Nothing moved: claim bytes, evidence, locks, side effects.
        assert.deepEqual(claimFileBytes(testCase), claimBefore, 'the claim is byte-equivalent');
        assert.deepEqual(reconciliationFiles(testCase, 'resolutions'), [], 'no resolution record was written');
        assert.deepEqual(reconciliationFiles(testCase, 'pending'), [], 'no pending reconciliation lock remains');
        assert.equal(reconciler.listResolutionsByMission(missionId).length, 0);
        assert.equal(sideEffectCount(testCase), 1, 'side effects did not increase');
        assert.equal(retry.durableState?.claim?.state, 'active');
        assert.equal(retry.durableState?.completed, null);
      } finally {
        blocked.kill('SIGKILL');
        await waitFor(() => blocked.killed || blocked.exitCode !== null, 'the blocking worker to exit', 10_000);
      }
    });
  });
});
