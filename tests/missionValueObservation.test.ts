import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  MISSION_VALUE_OBSERVATION_VERSION,
  createMissionValueObservation,
  calculateRealAIValue,
  REAL_AI_VALUE_CALCULATION_VERSION,
  RealAIValueValidationError,
} from '../src/index.js';
import type {
  RealAIValueInput,
  CreateMissionValueObservationInput,
  MissionRealAIValueObservation,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function validObservationInput(
  overrides: Partial<CreateMissionValueObservationInput> = {},
): CreateMissionValueObservationInput {
  return {
    missionId: 'mission-001',
    traceId: 'trace-001',
    product: 'auto_poster',
    action: 'autoposter.post.schedule',
    factors: validFactors(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Mission Real AI Value Observation P0', () => {
  // Test 1 — Valid observation with correct canonical mission identity
  it('1. creates a valid observation with the correct canonical mission identity', () => {
    const input = validObservationInput();
    const observation = createMissionValueObservation(input);

    assert.strictEqual(observation.mission.missionId, 'mission-001');
    assert.strictEqual(observation.mission.traceId, 'trace-001');
    assert.strictEqual(observation.mission.product, 'auto_poster');
    assert.strictEqual(observation.mission.action, 'autoposter.post.schedule');
  });

  // Test 2 — Embedded calculation matches calculateRealAIValue exactly
  it('2. embeds a Real AI Value calculation matching calculateRealAIValue exactly', () => {
    const factors = validFactors();
    const directOutput = calculateRealAIValue(factors);

    const observation = createMissionValueObservation(validObservationInput({ factors }));

    assert.deepStrictEqual(observation.value, directOutput);
    assert.strictEqual(observation.value.version, REAL_AI_VALUE_CALCULATION_VERSION);
    assert.strictEqual(observation.value.realAIValue, directOutput.realAIValue);
    assert.deepStrictEqual(observation.value.inputFactors, directOutput.inputFactors);
    assert.strictEqual(observation.value.capability, directOutput.capability);
    assert.strictEqual(observation.value.controlledExecution, directOutput.controlledExecution);
    assert.strictEqual(observation.value.numerator, directOutput.numerator);
    assert.strictEqual(observation.value.denominator, directOutput.denominator);
    assert.strictEqual(observation.value.primaryBottleneck, directOutput.primaryBottleneck);
  });

  // Test 3 — Observation carries the expected observation version
  it('3. carries the expected observation version', () => {
    const observation = createMissionValueObservation(validObservationInput());

    assert.strictEqual(observation.observationVersion, MISSION_VALUE_OBSERVATION_VERSION);
    assert.strictEqual(observation.observationVersion, 'mission-real-ai-value-observation/v1');
  });

  // Test 4 — Observation is explicitly non-authoritative
  it('4. is explicitly non-authoritative', () => {
    const observation = createMissionValueObservation(validObservationInput());

    assert.strictEqual(observation.authority, 'non-authoritative');

    // Prove the authority field is a concrete value, not optional or nullable.
    assert.ok('authority' in observation);
    assert.notStrictEqual(observation.authority, undefined);
    assert.notStrictEqual(observation.authority, null);
  });

  // Test 5 — Invalid factor input fails through existing validation contract
  it('5. invalid factor input fails through the existing Real AI Value validation contract', () => {
    // Missing factor
    const incompleteFactor: Record<string, number> = { correctObjective: 0.9 };
    assert.throws(
      () =>
        createMissionValueObservation(
          validObservationInput({ factors: incompleteFactor as unknown as RealAIValueInput }),
        ),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'MISSING_FACTOR'
        );
      },
    );

    // Out of range factor
    assert.throws(
      () =>
        createMissionValueObservation(
          validObservationInput({ factors: validFactors({ intelligence: 1.5 }) }),
        ),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'OUT_OF_RANGE' &&
          err.factor === 'intelligence'
        );
      },
    );

    // Zero denominator
    assert.throws(
      () =>
        createMissionValueObservation(
          validObservationInput({ factors: validFactors({ cost: 0 }) }),
        ),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'ZERO_DENOMINATOR' &&
          err.factor === 'cost'
        );
      },
    );

    // NaN factor
    assert.throws(
      () =>
        createMissionValueObservation(
          validObservationInput({ factors: validFactors({ risk: NaN }) }),
        ),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'INVALID_TYPE' &&
          err.factor === 'risk'
        );
      },
    );
  });

  // Test 6 — No supplied factors: caller decides whether to call; missing
  // identity fields fail at the observation level, not at the value level.
  // This proves the seam is callable-optional: if no one calls
  // createMissionValueObservation, no observation is produced.
  it('6. missing mission identity fields prevent observation without affecting value calculation', () => {
    // The function requires explicit identity — empty missionId is rejected.
    assert.throws(
      () =>
        createMissionValueObservation({
          ...validObservationInput(),
          missionId: '',
        }),
      (err: unknown) => err instanceof TypeError,
    );

    // The standalone calculateRealAIValue still works with the same factors.
    const factors = validFactors();
    const directOutput = calculateRealAIValue(factors);
    assert.ok(directOutput.realAIValue > 0);
  });

  // Test 7 — Deterministic: same mission identity and factors produce equivalent output
  it('7. same mission identity and factors produce deterministic equivalent observation content', () => {
    const input = validObservationInput();
    const observationA = createMissionValueObservation(input);
    const observationB = createMissionValueObservation(input);

    assert.deepStrictEqual(observationA, observationB);
    assert.strictEqual(observationA.value.realAIValue, observationB.value.realAIValue);
    assert.deepStrictEqual(observationA.mission, observationB.mission);
  });

  // Test 8 — No execution, approval, retry, completion, or rejection depends
  // on the calculated value. This is a structural test: the observation type
  // carries no fields that can influence runtime decisions.
  it('8. observation carries no fields that can influence runtime execution decisions', () => {
    const observation: MissionRealAIValueObservation =
      createMissionValueObservation(validObservationInput());

    // Enumerate all top-level keys.
    const keys = Object.keys(observation);
    assert.deepStrictEqual(keys.sort(), [
      'authority',
      'mission',
      'observationVersion',
      'value',
    ]);

    // No decision-influencing fields exist.
    const obs = observation as unknown as Record<string, unknown>;
    assert.strictEqual('approved' in obs, false);
    assert.strictEqual('rejected' in obs, false);
    assert.strictEqual('retry' in obs, false);
    assert.strictEqual('status' in obs, false);
    assert.strictEqual('shouldBlock' in obs, false);
    assert.strictEqual('threshold' in obs, false);
    assert.strictEqual('weight' in obs, false);
    assert.strictEqual('rank' in obs, false);
    assert.strictEqual('policy' in obs, false);

    // Authority explicitly says non-authoritative.
    assert.strictEqual(observation.authority, 'non-authoritative');
  });

  // Test 9 — Existing Real AI Value tests remain unchanged.
  // This test doesn't re-test the contract; it verifies the contract is still
  // importable and produces expected results — proving no breakage.
  it('9. existing Real AI Value contract is unmodified and still functions correctly', () => {
    const factors = validFactors();
    const output = calculateRealAIValue(factors);

    assert.strictEqual(output.version, REAL_AI_VALUE_CALCULATION_VERSION);
    assert.strictEqual(typeof output.realAIValue, 'number');
    assert.ok(Number.isFinite(output.realAIValue));
    assert.strictEqual(Object.isFrozen(output), true);
    assert.strictEqual(Object.isFrozen(output.inputFactors), true);
  });

  // Test 10 — Observation is frozen / immutable (aligns with contract freeze convention).
  it('10. observation is immutable', () => {
    const observation = createMissionValueObservation(validObservationInput());

    assert.strictEqual(Object.isFrozen(observation), true);
    assert.strictEqual(Object.isFrozen(observation.mission), true);
    assert.strictEqual(Object.isFrozen(observation.value), true);
  });
});
