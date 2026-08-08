/**
 * Durable mission claim & replay tests.
 *
 * Every claim of cross-process safety here is proven with real child
 * processes. Two `executeMission` calls inside one Node process would only
 * re-prove the existing in-process coalescing, so they are never used for that
 * purpose.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  RUNTIME_DURABLE_STORE_SCHEMA_VERSION,
  RuntimeDurableStateError,
  createDurableIdempotencyStore,
} from '../src/durableIdempotencyStore.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../src/missions.js';
import { createApprovalAuthorityHarness } from './fixtures/approvalAuthorityHarness.js';
import type { DurableMissionWorkerConfig } from './fixtures/durableMissionWorker.js';

const workerPath = fileURLToPath(new URL('./fixtures/durableMissionWorker.js', import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), 'chanter-durable-'));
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

function missionsDirOf(testCase: TestCase): string {
  return join(testCase.stateDir, 'missions');
}

function stateFiles(testCase: TestCase): string[] {
  const dir = missionsDirOf(testCase);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function makeMission(overrides: Partial<RuntimeMissionRequest> = {}): RuntimeMissionRequest {
  return {
    missionId: 'mission-durable-1',
    product: 'auto_poster',
    action: 'test.durable.write',
    actor: { id: 'tester', kind: 'service' },
    tenant: { userId: 'owner-1', workspaceId: 'workspace-1', accountId: 'account-1' },
    input: { caption: 'hello', provider: 'tiktok' },
    idempotencyKey: 'idem-key-1',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Child-process harness
// ---------------------------------------------------------------------------

let workerCounter = 0;

function writeWorkerConfig(
  testCase: TestCase,
  config: Omit<DurableMissionWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>
    & Partial<Pick<DurableMissionWorkerConfig, 'resultFile'>>
): { configPath: string; resultFile: string } {
  const id = ++workerCounter;
  const resultFile = config.resultFile ?? join(testCase.root, `result-${id}.json`);
  const configPath = join(testCase.root, `worker-${id}.json`);
  const full: DurableMissionWorkerConfig = {
    ...config,
    stateDir: testCase.stateDir,
    effectsDir: testCase.effectsDir,
    resultFile,
  };
  writeFileSync(configPath, JSON.stringify(full), 'utf8');
  return { configPath, resultFile };
}

/** Runs one mission in its own real process and returns that process's result. */
function runWorkerProcess(
  testCase: TestCase,
  config: Omit<DurableMissionWorkerConfig, 'stateDir' | 'effectsDir' | 'resultFile'>
): RuntimeMissionResult {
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
  return JSON.parse(readFileSync(resultFile, 'utf8')) as RuntimeMissionResult;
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
    id: 'durable-test-adapter',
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
// 1. Interface conformance and public API compatibility
// ---------------------------------------------------------------------------

describe('durable idempotency store — contract', () => {
  it('implements the mission store interface plus the additive claim seam', () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    for (const method of [
      'getByMissionId',
      'set',
      'claimExecution',
      'completeExecution',
      'releaseExecution',
      'abandonExecution',
    ] as const) {
      assert.equal(typeof store[method], 'function', `missing ${method}`);
    }
  });

  it('rejects an empty state directory with a typed, bounded error', () => {
    assert.throws(
      () => createDurableIdempotencyStore({ stateDir: '  ' }),
      (error: unknown) =>
        error instanceof RuntimeDurableStateError && error.code === 'RUNTIME_DURABLE_STATE_DIR_INVALID'
    );
  });

  it('reads back a completed record in the same process', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(makeMission(), { registry, idempotencyStore: store });
    assert.equal(result.status, 'succeeded');
    assert.equal(calls.length, 1);

    const record = store.getByMissionId('mission-durable-1');
    assert.ok(record, 'expected a durable record');
    assert.equal(record.binding.idempotencyKey, 'idem-key-1');
    assert.equal(record.binding.provider, 'tiktok');
    assert.deepEqual(record.result.output, result.output);
    assert.equal(record.result.status, 'succeeded');
  });

  it('leaves no claim file and no temporary file after a successful completion', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    await executeMission(makeMission(), { registry, idempotencyStore: store });

    const files = stateFiles(testCase);
    assert.equal(files.length, 1, `expected exactly one state file, saw ${files.join(', ')}`);
    assert.match(files[0]!, /^[0-9a-f]{64}\.json$/);
  });

  it('treats the claim retirement hard-link alias as the same fail-closed authority', async () => {
    const testCase = newCase();
    const firstStore = createDurableIdempotencyStore({
      stateDir: testCase.stateDir,
      ownerId: 'retirement-owner',
    });
    const binding = {
      missionId: 'mission-retirement-pin',
      action: 'test.durable.write',
      workspaceId: 'workspace-1',
      provider: 'tiktok',
      accountId: 'account-1',
      idempotencyKey: 'retirement-key',
      payloadHash: 'a'.repeat(64),
      downstreamOperationType: 'auto_poster:test.durable.write',
      approvalAuthorityBindingHash: null,
    };
    const firstClaim = firstStore.claimExecution!(binding);
    assert.equal(firstClaim.kind, 'claimed');
    if (firstClaim.kind !== 'claimed') return;
    const missionsDir = missionsDirOf(testCase);
    const claimName = readdirSync(missionsDir).find((name) => name.endsWith('.claim'));
    assert.ok(claimName);
    const claimPath = join(missionsDir, claimName);
    const retirementPath = `${claimPath.slice(0, -'.claim'.length)}.claim-retirement`;
    linkSync(claimPath, retirementPath);

    const duplicateRetirement = firstStore.retireClaim!({
      missionId: binding.missionId,
      claimId: firstClaim.claim.claimId,
      state: 'active',
    });
    assert.equal(duplicateRetirement.kind, 'conflict');
    assert.equal(existsSync(claimPath), true);

    assert.throws(
      () => firstStore.abandonExecution!(firstClaim.claim, 'must not replace a pinned claim'),
      (error: unknown) => error instanceof RuntimeDurableStateError
        && error.code === 'RUNTIME_DURABLE_WRITE_FAILED'
        && /mutation/.test(error.message),
      'an unresolved transition must surface exact-pin contention instead of reporting success',
    );
    assert.equal(
      firstStore.inspectDurableState!(binding.missionId).claim?.state,
      'active',
      'active-to-unresolved mutation participates in the same exact pin protocol',
    );

    const contender = createDurableIdempotencyStore({
      stateDir: testCase.stateDir,
      ownerId: 'contending-owner',
    });
    assert.equal(contender.claimExecution!(binding).kind, 'active_claim');

    // Simulate process loss after the exact old primary was removed but before
    // its hard-link alias was cleaned up. The old claim must remain visible,
    // and no replacement claim may be published.
    unlinkSync(claimPath);
    const aliasOnlyState = contender.inspectDurableState!(binding.missionId);
    assert.equal(aliasOnlyState.claim?.claimId, firstClaim.claim.claimId);
    assert.equal(contender.claimExecution!(binding).kind, 'active_claim');
    assert.equal(existsSync(claimPath), false);

    // Windows reports ENOENT for link(old-primary, existing-alias) once the
    // primary name is gone. A peer that is still finishing the exact same
    // retirement must therefore converge after that alias clears, not poison
    // the operation with a false conflict.
    const aliasRemover = spawn(
      process.execPath,
      [
        '-e',
        "const fs=require('node:fs');setTimeout(()=>fs.unlinkSync(process.argv[1]),50)",
        retirementPath,
      ],
      { stdio: 'ignore' },
    );
    const aliasRemoverExit = new Promise<number>((resolveExit, rejectExit) => {
      aliasRemover.on('exit', (code) => resolveExit(code ?? -1));
      aliasRemover.on('error', rejectExit);
    });
    assert.deepEqual(firstStore.retireClaim!({
      missionId: binding.missionId,
      claimId: firstClaim.claim.claimId,
      state: 'active',
    }), { kind: 'already_absent' });
    assert.equal(await aliasRemoverExit, 0);

    const replacement = contender.claimExecution!(binding);
    assert.equal(replacement.kind, 'claimed');
    if (replacement.kind === 'claimed') {
      assert.notEqual(replacement.claim.claimId, firstClaim.claim.claimId);
    }

    // A split primary/alias pair can only be corruption or an interrupted
    // mutation. It must never be collapsed into whichever pathname was read
    // first, because those files identify different authorities.
    writeFileSync(retirementPath, readFileSync(claimPath));
    assert.throws(
      () => contender.inspectDurableState!(binding.missionId),
      (error: unknown) => error instanceof RuntimeDurableStateError
        && error.code === 'RUNTIME_DURABLE_RECORD_MALFORMED',
    );
    assert.equal(contender.claimExecution!(binding).kind, 'corrupted_state');
    unlinkSync(retirementPath);
  });
});

// ---------------------------------------------------------------------------
// 2. Restart-safe replay (real process restart)
// ---------------------------------------------------------------------------

describe('durable idempotency store — restart replay', () => {
  it('replays the persisted result in a later process without invoking the adapter', () => {
    const testCase = newCase();
    const mission = makeMission();

    const first = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(first.status, 'succeeded');
    assert.equal(first.idempotency.outcome, 'first_execution');
    assert.equal(sideEffectCount(testCase), 1);

    // Process A has exited. Process B opens the same state directory.
    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(second.status, 'duplicate');
    assert.equal(second.idempotency.outcome, 'duplicate');
    assert.equal(second.idempotency.originalMissionId, mission.missionId);
    assert.deepEqual(second.output, first.output);
    assert.equal(
      sideEffectCount(testCase),
      1,
      'the adapter must not run a second time after restart'
    );
  });

  it('rejects the same key with a changed payload after restart', () => {
    const testCase = newCase();
    const mission = makeMission();

    assert.equal(runWorkerProcess(testCase, { mission, adapterMode: 'succeed' }).status, 'succeeded');

    const changed = runWorkerProcess(testCase, {
      mission: { ...mission, input: { caption: 'tampered', provider: 'tiktok' } },
      adapterMode: 'succeed',
    });
    assert.equal(changed.status, 'validation_failed');
    assert.equal(changed.errors[0]?.code, 'RUNTIME_PAYLOAD_MISMATCH');
    assert.equal(changed.idempotency.outcome, 'mismatch');
    assert.equal(sideEffectCount(testCase), 1);
  });

  it('rejects the same key with a changed tenant or provider scope after restart', () => {
    const testCase = newCase();
    const mission = makeMission();
    assert.equal(runWorkerProcess(testCase, { mission, adapterMode: 'succeed' }).status, 'succeeded');

    const changedAccount = runWorkerProcess(testCase, {
      mission: { ...mission, tenant: { ...mission.tenant, accountId: 'account-2' } },
      adapterMode: 'succeed',
    });
    assert.equal(changedAccount.status, 'validation_failed');
    assert.equal(changedAccount.errors[0]?.code, 'RUNTIME_REPLAY_SCOPE_MISMATCH');

    const changedWorkspace = runWorkerProcess(testCase, {
      mission: { ...mission, tenant: { ...mission.tenant, workspaceId: 'workspace-2' } },
      adapterMode: 'succeed',
    });
    assert.equal(changedWorkspace.status, 'validation_failed');
    assert.equal(changedWorkspace.errors[0]?.code, 'RUNTIME_REPLAY_SCOPE_MISMATCH');

    const changedProvider = runWorkerProcess(testCase, {
      mission: { ...mission, input: { caption: 'hello', provider: 'youtube' } },
      adapterMode: 'succeed',
    });
    assert.equal(changedProvider.status, 'validation_failed');
    assert.equal(changedProvider.errors[0]?.code, 'RUNTIME_REPLAY_SCOPE_MISMATCH');

    const changedKey = runWorkerProcess(testCase, {
      mission: { ...mission, idempotencyKey: 'idem-key-2' },
      adapterMode: 'succeed',
    });
    assert.equal(changedKey.status, 'validation_failed');
    assert.equal(changedKey.errors[0]?.code, 'RUNTIME_IDEMPOTENCY_MISMATCH');

    assert.equal(sideEffectCount(testCase), 1, 'no mismatch may reach the adapter');
  });
});

// ---------------------------------------------------------------------------
// 3. Cross-process concurrency
// ---------------------------------------------------------------------------

describe('durable idempotency store — cross-process concurrency', () => {
  it('gives exactly one of two simultaneous processes execution authority', async () => {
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

    // Both processes are loaded and waiting; release them on the same instant.
    await Promise.all(specs.map((spec) => waitForFile(spec.readyFile)));
    writeFileSync(startFile, 'go', 'utf8');

    const codes = await Promise.race([
      Promise.all(exits),
      delay(30_000).then(() => {
        for (const child of children) child.kill('SIGKILL');
        throw new Error('cross-process claim test did not terminate within its bound');
      }),
    ]);
    assert.deepEqual(codes, [0, 0], 'both processes must terminate cleanly');

    const results = specs.map(
      (spec) => JSON.parse(readFileSync(spec.resultFile, 'utf8')) as RuntimeMissionResult
    );
    const executed = results.filter((result) => result.status === 'succeeded');
    assert.equal(executed.length, 1, `expected exactly one executor, saw ${results.map((r) => r.status).join(', ')}`);
    assert.equal(
      sideEffectCount(testCase),
      1,
      'the external side effect must happen exactly once across both processes'
    );

    // The non-executing process reports the truth: either it observed the
    // active claim, or the winner had already finished and it replayed.
    const other = results.find((result) => result.status !== 'succeeded')!;
    assert.ok(
      (other.status === 'unavailable' && other.errors[0]?.code === 'RUNTIME_MISSION_CLAIM_ACTIVE')
        || (other.status === 'duplicate' && other.idempotency.outcome === 'duplicate'),
      `unexpected non-executing outcome: ${JSON.stringify({ status: other.status, errors: other.errors })}`
    );

    // No permanent lock survives a successful completion.
    const files = stateFiles(testCase);
    assert.equal(files.length, 1, `expected only the completed record, saw ${files.join(', ')}`);
    assert.match(files[0]!, /^[0-9a-f]{64}\.json$/);
  });
});

// ---------------------------------------------------------------------------
// 4. Interrupted execution stays fail-closed
// ---------------------------------------------------------------------------

describe('durable idempotency store — interrupted execution', () => {
  it('never auto-retries a mission whose owner was killed mid-adapter', async () => {
    const testCase = newCase();
    const mission = makeMission();

    const { configPath } = writeWorkerConfig(testCase, { mission, adapterMode: 'hang' });
    const owner = spawn(process.execPath, [workerPath, configPath], { stdio: 'ignore' });
    const ownerExit = new Promise<void>((resolveExit) => owner.on('exit', () => resolveExit()));

    // The side-effect marker proves the claim was acquired and the adapter ran.
    await waitForSideEffect(testCase);
    assert.ok(
      stateFiles(testCase).some((name) => name.endsWith('.claim')),
      'expected a durable claim while the owner is executing'
    );

    owner.kill('SIGKILL');
    await ownerExit;

    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(second.status, 'unavailable');
    assert.equal(second.errors[0]?.code, 'RUNTIME_MISSION_CLAIM_ACTIVE');
    assert.equal(
      sideEffectCount(testCase),
      1,
      'a second process must not repeat the side effect of an interrupted mission'
    );
  });

  it('marks an adapter that threw as unresolved so later processes fail closed', async () => {
    const testCase = newCase();
    const mission = makeMission();

    const thrown = runWorkerProcess(testCase, { mission, adapterMode: 'throw' });
    assert.equal(thrown.status, 'failed');
    assert.equal(thrown.errors[0]?.code, 'ADAPTER_EXCEPTION');
    assert.equal(sideEffectCount(testCase), 1);

    const second = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(second.status, 'failed');
    assert.equal(second.errors[0]?.code, 'RUNTIME_MISSION_OUTCOME_UNRESOLVED');
    assert.equal(
      sideEffectCount(testCase),
      1,
      'an uncertain outcome must never be retried automatically'
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Failure isolation — refusals never consume a durable claim
// ---------------------------------------------------------------------------

describe('durable idempotency store — failure isolation', () => {
  it('persists the approval checkpoint without consuming an execution claim', async () => {
    const testCase = newCase();
    const harness = createApprovalAuthorityHarness(join(testCase.root, 'approval-authority'));
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeMission({ action: 'test.durable.approve' });

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: harness.authorityFor(
        request,
        'auto_poster:test.durable.approve'
      ),
    });
    assert.equal(result.status, 'approval_required');
    assert.equal(calls.length, 0);
    const missionFiles = readdirSync(join(harness.stateDir, 'missions')).sort();
    assert.equal(missionFiles.length, 1);
    assert.match(missionFiles[0] ?? '', /\.approval-checkpoint$/u);
    assert.equal(missionFiles.some((name) => name.endsWith('.claim')), false);
    assert.equal(missionFiles.some((name) => name.endsWith('.json')), false);
    assert.equal(readdirSync(join(harness.stateDir, 'approval-evidence')).length, 1);
  });

  it('leaves no durable state when the runtime denies the action before the adapter', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const result = await executeMission(
      makeMission({ action: 'test.durable.not_supported' }),
      { registry, idempotencyStore: store }
    );
    assert.equal(result.status, 'denied');
    assert.equal(result.errors[0]?.code, 'UNSUPPORTED_ACTION');
    assert.equal(calls.length, 0);
    assert.deepEqual(stateFiles(testCase), []);
  });

  it('leaves no durable state for an invalid mission', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);

    const missingKey = await executeMission(
      makeMission({ idempotencyKey: undefined }),
      { registry, idempotencyStore: store }
    );
    assert.equal(missingKey.status, 'validation_failed');
    assert.equal(missingKey.errors[0]?.code, 'MISSING_IDEMPOTENCY_KEY');

    const missingTenant = await executeMission(
      makeMission({ tenant: { userId: '' } }),
      { registry, idempotencyStore: store }
    );
    assert.equal(missingTenant.status, 'validation_failed');

    assert.equal(calls.length, 0);
    assert.deepEqual(stateFiles(testCase), []);
  });

  it('releases the claim after a known pre-side-effect failure so a corrected retry works', () => {
    const testCase = newCase();
    const mission = makeMission();

    const failed = runWorkerProcess(testCase, { mission, adapterMode: 'fail' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.errors[0]?.code, 'KNOWN_PRE_SIDE_EFFECT_FAILURE');
    assert.equal(sideEffectCount(testCase), 0);
    assert.deepEqual(stateFiles(testCase), [], 'a known failure must not consume the mission key');

    const retried = runWorkerProcess(testCase, { mission, adapterMode: 'succeed' });
    assert.equal(retried.status, 'succeeded');
    assert.equal(sideEffectCount(testCase), 1);
  });
});

// ---------------------------------------------------------------------------
// 6. Durability, integrity, and path safety
// ---------------------------------------------------------------------------

describe('durable idempotency store — integrity and path safety', () => {
  async function seedCompletedMission(testCase: TestCase): Promise<string> {
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const { adapter } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    await executeMission(makeMission(), { registry, idempotencyStore: store });
    const files = stateFiles(testCase).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 1);
    return join(missionsDirOf(testCase), files[0]!);
  }

  it('fails closed on corrupted record bytes', async () => {
    const testCase = newCase();
    const recordPath = await seedCompletedMission(testCase);
    writeFileSync(recordPath, '{"schemaVersion":"runtime-durable-mission-store-v1","kind":', 'utf8');

    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    assert.throws(
      () => store.getByMissionId('mission-durable-1'),
      (error: unknown) =>
        error instanceof RuntimeDurableStateError && error.code === 'RUNTIME_DURABLE_RECORD_MALFORMED'
    );
  });

  it('fails closed when the replay binding was modified after the write', async () => {
    const testCase = newCase();
    const recordPath = await seedCompletedMission(testCase);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    (record.binding as Record<string, unknown>).accountId = 'account-attacker';
    writeFileSync(recordPath, JSON.stringify(record), 'utf8');

    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    assert.throws(
      () => store.getByMissionId('mission-durable-1'),
      (error: unknown) =>
        error instanceof RuntimeDurableStateError
        && error.code === 'RUNTIME_DURABLE_RECORD_INTEGRITY_FAILED'
    );
  });

  it('fails closed on an unknown schema version', async () => {
    const testCase = newCase();
    const recordPath = await seedCompletedMission(testCase);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    record.schemaVersion = `${RUNTIME_DURABLE_STORE_SCHEMA_VERSION}-from-the-future`;
    writeFileSync(recordPath, JSON.stringify(record), 'utf8');

    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    assert.throws(
      () => store.getByMissionId('mission-durable-1'),
      (error: unknown) =>
        error instanceof RuntimeDurableStateError
        && error.code === 'RUNTIME_DURABLE_RECORD_UNKNOWN_SCHEMA'
    );
  });

  it('fails closed on an oversized record', async () => {
    const testCase = newCase();
    const recordPath = await seedCompletedMission(testCase);
    writeFileSync(recordPath, 'x'.repeat(4096), 'utf8');

    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir, maxRecordBytes: 1024 });
    assert.throws(
      () => store.getByMissionId('mission-durable-1'),
      (error: unknown) =>
        error instanceof RuntimeDurableStateError && error.code === 'RUNTIME_DURABLE_RECORD_OVERSIZED'
    );
  });

  it('never accepts a partial temporary file as valid state', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    mkdirSync(missionsDirOf(testCase), { recursive: true });
    writeFileSync(join(missionsDirOf(testCase), 'half-written.tmp'), '{"schemaVersion"', 'utf8');

    assert.equal(
      store.getByMissionId('mission-durable-1'),
      undefined,
      'a stray temporary file must never be read as a completed record'
    );

    const { adapter, calls } = makeLocalAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const result = await executeMission(makeMission(), { registry, idempotencyStore: store });
    assert.equal(result.status, 'succeeded');
    assert.equal(calls.length, 1);
  });

  it('fails closed when a symbolic link is planted at the record path', async () => {
    const testCase = newCase();
    const recordPath = await seedCompletedMission(testCase);
    const decoy = join(testCase.root, 'decoy.json');
    writeFileSync(decoy, readFileSync(recordPath, 'utf8'), 'utf8');
    rmSync(recordPath);
    try {
      symlinkSync(decoy, recordPath, 'file');
    } catch {
      // Creating symlinks needs elevation or Developer Mode on Windows. The
      // rejection is only asserted where the platform lets us plant one.
      return;
    }

    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    assert.throws(
      () => store.getByMissionId('mission-durable-1'),
      (error: unknown) =>
        error instanceof RuntimeDurableStateError && error.code === 'RUNTIME_DURABLE_STATE_SYMLINK'
    );
  });

  it('cannot be steered outside the state directory by a hostile mission id', () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const hostileId = '../../../../escaped-mission';
    store.set({
      binding: {
        missionId: hostileId,
        action: 'test.durable.write',
        workspaceId: null,
        provider: null,
        accountId: null,
        idempotencyKey: 'idem-key-1',
        payloadHash: 'a'.repeat(64),
        downstreamOperationType: 'auto_poster:test.durable.write',
        approvalAuthorityBindingHash: null,
      },
      result: { missionId: hostileId, status: 'succeeded' } as unknown as RuntimeMissionResult,
    });

    const files = stateFiles(testCase);
    assert.equal(files.length, 1, `expected one hashed state file, saw ${files.join(', ')}`);
    assert.match(files[0]!, /^[0-9a-f]{64}\.json$/);
    assert.ok(!existsSync(join(testCase.stateDir, '..', 'escaped-mission')));
    assert.ok(!existsSync(join(testRoot, 'escaped-mission')));
    assert.equal(store.getByMissionId(hostileId)?.binding.missionId, hostileId);
  });

  it('persists only what already passed the runtime redaction boundary', async () => {
    const testCase = newCase();
    const store = createDurableIdempotencyStore({ stateDir: testCase.stateDir });
    const secret = 'sk-live-9f3a2b7c1d8e4f6a0b5c9d2e';
    const { adapter } = makeLocalAdapter();
    const leaky: RuntimeMissionAdapter = {
      ...adapter,
      async execute() {
        return { ok: true, output: { apiKey: secret, note: `authorization: Bearer ${secret}` } };
      },
    };
    const registry = createMissionAdapterRegistry([leaky]);

    const result = await executeMission(makeMission(), { registry, idempotencyStore: store });
    assert.equal(result.status, 'succeeded');

    const files = stateFiles(testCase).filter((name) => name.endsWith('.json'));
    const bytes = readFileSync(join(missionsDirOf(testCase), files[0]!), 'utf8');
    assert.ok(!bytes.includes(secret), 'a secret reached the durable state file');
    assert.ok(bytes.includes('[REDACTED]'), 'expected the redaction marker in the persisted record');
  });

  it('creates state files with restrictive permissions where the platform honors them', async () => {
    const testCase = newCase();
    const recordPath = await seedCompletedMission(testCase);
    if (process.platform === 'win32') return;
    assert.equal(statSync(recordPath).mode & 0o777, 0o600);
  });
});
