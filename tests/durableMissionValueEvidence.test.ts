import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  createDurableIdempotencyStore,
  createMissionAdapterRegistry,
  executeMission,
  attachMissionValueObservation,
  calculateRealAIValue,
  createMissionValueObservation,
  REAL_AI_VALUE_CALCULATION_VERSION,
  MISSION_VALUE_OBSERVATION_VERSION,
  RealAIValueValidationError,
  type RealAIValueInput,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../src/index.js';

const testRoot = mkdtempSync(join(tmpdir(), 'chanter-value-evidence-'));
let caseCounter = 0;

after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

function validFactors(overrides: Partial<RealAIValueInput> = {}): RealAIValueInput {
  return {
    correctObjective: 0.9,
    intelligence: 0.8,
    tools: 0.85,
    memory: 0.75,
    context: 0.8,
    orchestration: 0.9,
    persistence: 0.85,
    recovery: 0.8,
    humanAuthority: 0.95,
    verification: 0.9,
    learning: 0.85,
    cost: 0.2,
    risk: 0.1,
    friction: 0.15,
    ...overrides,
  };
}

function makeMission(overrides: Partial<RuntimeMissionRequest> = {}): RuntimeMissionRequest {
  return {
    missionId: 'mission-value-evidence-1',
    traceId: 'trace-value-evidence-1',
    product: 'auto_poster',
    action: 'test.durable.write',
    actor: { id: 'tester', kind: 'service' },
    tenant: { userId: 'owner-1', workspaceId: 'workspace-1', accountId: 'account-1' },
    input: { caption: 'hello', provider: 'tiktok' },
    idempotencyKey: 'idem-key-val-1',
    ...overrides,
  };
}

function makeLocalAdapter(): RuntimeMissionAdapter {
  return {
    id: 'value-evidence-test-adapter',
    product: 'auto_poster',
    version: '1.0.0',
    actions: [
      {
        action: 'test.durable.write',
        description: 'performs a recorded write action',
        policyActionType: 'write',
        riskLevel: 'medium',
        executionPolicy: 'local_only',
        requiresIdempotencyKey: true,
      },
    ],
    async execute(request) {
      return { ok: true, output: { echoed: request.action } };
    },
  };
}

describe('Durable Mission Value Evidence P0', () => {
  // Test 1 & 2 & 3 & 4 — End-to-end proof: terminal mission result → Real AI Value observation → durable record → reload/replay → exact equivalence
  it('1-4. writes terminal mission value observation to real durable store and reloads exact equivalent', async () => {
    const stateDir = join(testRoot, `case-${++caseCounter}`);
    const store = createDurableIdempotencyStore({ stateDir });
    const registry = createMissionAdapterRegistry([makeLocalAdapter()]);
    const request = makeMission();
    const factors = validFactors();

    // 1. Run terminal mission result
    const initialResult = await executeMission(request, {
      registry,
      idempotencyStore: store,
      valueFactors: factors,
    });

    assert.equal(initialResult.status, 'succeeded');
    assert.ok(initialResult.valueObservation);

    // 2. Dispose/recreate in-memory store state pointing to the same real persistence path
    const reloadedStore = createDurableIdempotencyStore({ stateDir });
    const reloadedRecord = reloadedStore.getByMissionId(request.missionId);

    assert.ok(reloadedRecord, 'Expected durable record to exist on disk');
    const reloadedResult = reloadedRecord.result;
    assert.ok(reloadedResult.valueObservation, 'Expected reloaded result to carry valueObservation');

    const directObservation = createMissionValueObservation({
      missionId: request.missionId,
      traceId: request.traceId!,
      product: request.product,
      action: request.action,
      factors,
    });

    // Assert exact equivalence
    assert.deepStrictEqual(reloadedResult.valueObservation, directObservation);
    assert.strictEqual(reloadedResult.valueObservation.observationVersion, MISSION_VALUE_OBSERVATION_VERSION);
    assert.strictEqual(reloadedResult.valueObservation.value.version, REAL_AI_VALUE_CALCULATION_VERSION);
    assert.deepStrictEqual(reloadedResult.valueObservation.mission, {
      missionId: request.missionId,
      traceId: request.traceId!,
      product: request.product,
      action: request.action,
    });
    assert.deepStrictEqual(reloadedResult.valueObservation.value.inputFactors, factors);

    // Intermediates & final value & bottleneck
    const directValue = calculateRealAIValue(factors);
    assert.strictEqual(reloadedResult.valueObservation.value.capability, directValue.capability);
    assert.strictEqual(reloadedResult.valueObservation.value.controlledExecution, directValue.controlledExecution);
    assert.strictEqual(reloadedResult.valueObservation.value.numerator, directValue.numerator);
    assert.strictEqual(reloadedResult.valueObservation.value.denominator, directValue.denominator);
    assert.strictEqual(reloadedResult.valueObservation.value.realAIValue, directValue.realAIValue);
    assert.strictEqual(reloadedResult.valueObservation.value.primaryBottleneck, directValue.primaryBottleneck);

    // Replay through executeMission with reloaded store
    const replayedResult = await executeMission(request, {
      registry,
      idempotencyStore: reloadedStore,
    });
    assert.equal(replayedResult.status, 'duplicate');
    assert.deepStrictEqual(replayedResult.valueObservation, reloadedResult.valueObservation);
  });

  // Test 5 — Existing durable records without value evidence remain readable
  it('5. existing durable records without value evidence remain fully readable (backward compatibility)', async () => {
    const stateDir = join(testRoot, `case-${++caseCounter}`);
    const store = createDurableIdempotencyStore({ stateDir });
    const registry = createMissionAdapterRegistry([makeLocalAdapter()]);
    const request = makeMission();

    // Execute mission without valueFactors
    const legacyResult = await executeMission(request, {
      registry,
      idempotencyStore: store,
    });

    assert.equal(legacyResult.status, 'succeeded');
    assert.strictEqual(legacyResult.valueObservation, null);

    // Reload from fresh store instance
    const reloadedStore = createDurableIdempotencyStore({ stateDir });
    const reloadedRecord = reloadedStore.getByMissionId(request.missionId);

    assert.ok(reloadedRecord);
    assert.equal(reloadedRecord.result.status, 'succeeded');
    assert.strictEqual(reloadedRecord.result.valueObservation, null);
  });

  // Test 6 — Invalid value observations cannot be persisted through the public API
  it('6. invalid factor inputs fail validation and cannot produce/persist invalid observations', async () => {
    const stateDir = join(testRoot, `case-${++caseCounter}`);
    const store = createDurableIdempotencyStore({ stateDir });

    const request = makeMission();
    const fakeResult: RuntimeMissionResult = {
      missionId: request.missionId,
      traceId: request.traceId!,
      product: request.product,
      action: request.action,
      status: 'succeeded',
      output: null,
      evidence: null,
      warnings: [],
      errors: [],
      policyDecision: null,
      approvalDecision: { required: false, approved: false, approvedBy: null },
      idempotency: { key: request.idempotencyKey!, outcome: 'first_execution' },
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 10,
    };

    // Invalid factor (cost: 0 -> division by zero)
    const invalidFactors = validFactors({ cost: 0 });

    assert.throws(
      () => attachMissionValueObservation(fakeResult, invalidFactors),
      (err: unknown) => err instanceof RealAIValueValidationError && err.code === 'ZERO_DENOMINATOR',
    );

    // Attempt to persist record with unattached/invalid factor fails at calculation time
    await assert.rejects(
      async () =>
        executeMission(request, {
          registry: createMissionAdapterRegistry([makeLocalAdapter()]),
          idempotencyStore: store,
          valueFactors: invalidFactors,
        }),
      (err: unknown) => err instanceof RealAIValueValidationError && err.code === 'ZERO_DENOMINATOR',
    );
  });

  // Test 7 & 8 — Value evidence does not alter terminal outcome, approval decision, retry, or execution authority
  it('7-8. value evidence presence does not alter mission outcome, approval, or execution authority', async () => {
    const stateDirA = join(testRoot, `case-${++caseCounter}`);
    const stateDirB = join(testRoot, `case-${++caseCounter}`);
    const storeA = createDurableIdempotencyStore({ stateDir: stateDirA });
    const storeB = createDurableIdempotencyStore({ stateDir: stateDirB });
    const registry = createMissionAdapterRegistry([makeLocalAdapter()]);
    const request = makeMission();

    const resultWithoutValue = await executeMission(request, {
      registry,
      idempotencyStore: storeA,
    });

    const resultWithValue = await executeMission(request, {
      registry,
      idempotencyStore: storeB,
      valueFactors: validFactors(),
    });

    // Control assertions
    assert.strictEqual(resultWithoutValue.status, resultWithValue.status);
    assert.strictEqual(resultWithoutValue.status, 'succeeded');
    assert.deepStrictEqual(resultWithoutValue.errors, resultWithValue.errors);
    assert.deepStrictEqual(resultWithoutValue.output, resultWithValue.output);
    assert.strictEqual(resultWithoutValue.policyDecision?.allowed, resultWithValue.policyDecision?.allowed);
    assert.strictEqual(
      resultWithoutValue.policyDecision?.approvalRequired,
      resultWithValue.policyDecision?.approvalRequired,
    );
    assert.deepStrictEqual(resultWithoutValue.approvalDecision, resultWithValue.approvalDecision);
    assert.strictEqual(resultWithoutValue.idempotency.outcome, resultWithValue.idempotency.outcome);
  });

  // Test 9 — Repeated persistence/reload is deterministic
  it('9. repeated persistence and reload of value evidence is strictly deterministic', async () => {
    const stateDir = join(testRoot, `case-${++caseCounter}`);
    const store = createDurableIdempotencyStore({ stateDir });
    const request = makeMission();
    const factors = validFactors();

    const baseResult: RuntimeMissionResult = {
      missionId: request.missionId,
      traceId: request.traceId!,
      product: request.product,
      action: request.action,
      status: 'succeeded',
      output: { data: 'test' },
      evidence: null,
      warnings: [],
      errors: [],
      policyDecision: null,
      approvalDecision: { required: false, approved: false, approvedBy: null },
      idempotency: { key: request.idempotencyKey!, outcome: 'first_execution' },
      startedAt: '2026-08-02T12:00:00.000Z',
      completedAt: '2026-08-02T12:00:01.000Z',
      durationMs: 1000,
    };

    const observedResult = attachMissionValueObservation(baseResult, factors);

    store.set({
      binding: {
        missionId: request.missionId,
        action: request.action,
        workspaceId: 'workspace-1',
        provider: 'tiktok',
        accountId: 'account-1',
        idempotencyKey: request.idempotencyKey!,
        payloadHash: 'a'.repeat(64),
        downstreamOperationType: 'auto_poster:test.durable.write',
        approvalAuthorityBindingHash: null,
      },
      result: observedResult,
    });

    const reloadedA = store.getByMissionId(request.missionId)?.result;
    const reloadedB = createDurableIdempotencyStore({ stateDir }).getByMissionId(request.missionId)?.result;

    assert.deepStrictEqual(reloadedA, reloadedB);
    assert.deepStrictEqual(reloadedA?.valueObservation, observedResult.valueObservation);
  });

  // Test 10 — attachMissionValueObservation helper validation
  it('10. attachMissionValueObservation rejects mismatched mission references', () => {
    const request = makeMission();
    const baseResult: RuntimeMissionResult = {
      missionId: request.missionId,
      traceId: request.traceId!,
      product: request.product,
      action: request.action,
      status: 'succeeded',
      output: null,
      evidence: null,
      warnings: [],
      errors: [],
      policyDecision: null,
      approvalDecision: { required: false, approved: false, approvedBy: null },
      idempotency: { key: request.idempotencyKey!, outcome: 'first_execution' },
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 10,
    };

    const observationForDifferentMission = createMissionValueObservation({
      missionId: 'different-mission-id',
      traceId: 'different-trace-id',
      product: request.product,
      action: request.action,
      factors: validFactors(),
    });

    assert.throws(
      () => attachMissionValueObservation(baseResult, observationForDifferentMission),
      (err: unknown) => err instanceof TypeError && /Mission reference/.test((err as Error).message),
    );
  });
});
