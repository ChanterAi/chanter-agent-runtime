import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  REAL_AI_VALUE_CALCULATION_VERSION,
  REAL_AI_VALUE_FACTOR_NAMES,
  RealAIValueValidationError,
  calculateCapability,
  calculateControlledExecution,
  calculateRealAIValue,
} from '../src/index.js';
import type { RealAIValueInput } from '../src/index.js';

function validSampleInput(overrides: Partial<RealAIValueInput> = {}): RealAIValueInput {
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

describe('Executable Real AI Value Contract P0', () => {
  it('1. performs correct calculation with known baseline values', () => {
    const input: RealAIValueInput = {
      correctObjective: 1.0,
      intelligence: 1.0,
      tools: 1.0,
      memory: 1.0,
      context: 1.0,
      orchestration: 1.0,
      persistence: 1.0,
      recovery: 1.0,
      humanAuthority: 1.0,
      verification: 1.0,
      learning: 1.0,
      cost: 1.0,
      risk: 1.0,
      friction: 1.0,
    };

    const output = calculateRealAIValue(input);

    assert.strictEqual(output.version, REAL_AI_VALUE_CALCULATION_VERSION);
    assert.strictEqual(output.capability, 1.0);
    assert.strictEqual(output.controlledExecution, 1.0);
    assert.strictEqual(output.numerator, 1.0);
    assert.strictEqual(output.denominator, 1.0);
    assert.strictEqual(output.realAIValue, 1.0);
    assert.strictEqual(output.primaryBottleneck, 'correctObjective');
    assert.deepStrictEqual(output.inputFactors, input);
  });

  it('2. calculates capability correctly (Intelligence * Tools * Memory * Context)', () => {
    const intelligence = 0.8;
    const tools = 0.9;
    const memory = 0.7;
    const context = 0.5;

    const expectedCapability = intelligence * tools * memory * context;
    const actualCapability = calculateCapability(intelligence, tools, memory, context);

    assert.strictEqual(actualCapability, expectedCapability);
    assert.ok(Math.abs(actualCapability - 0.252) < 1e-9);

    const input = validSampleInput({ intelligence, tools, memory, context });
    const output = calculateRealAIValue(input);
    assert.strictEqual(output.capability, expectedCapability);
  });

  it('3. calculates controlledExecution correctly (Orchestration * Persistence * Recovery * HumanAuthority)', () => {
    const orchestration = 0.9;
    const persistence = 0.8;
    const recovery = 0.7;
    const humanAuthority = 0.6;

    const expectedControlledExecution = orchestration * persistence * recovery * humanAuthority;
    const actualControlledExecution = calculateControlledExecution(
      orchestration,
      persistence,
      recovery,
      humanAuthority,
    );

    assert.strictEqual(actualControlledExecution, expectedControlledExecution);
    assert.ok(Math.abs(actualControlledExecution - 0.3024) < 1e-9);

    const input = validSampleInput({ orchestration, persistence, recovery, humanAuthority });
    const output = calculateRealAIValue(input);
    assert.strictEqual(output.controlledExecution, expectedControlledExecution);
  });

  it('4. calculates full formula correctly ((CorrectObjective * Capability * ControlledExecution * Verification * Learning) / (Cost * Risk * Friction))', () => {
    const input: RealAIValueInput = {
      correctObjective: 0.9,
      intelligence: 0.8,
      tools: 0.9,
      memory: 0.7,
      context: 0.5,
      orchestration: 0.9,
      persistence: 0.8,
      recovery: 0.7,
      humanAuthority: 0.6,
      verification: 0.95,
      learning: 0.85,
      cost: 0.2,
      risk: 0.1,
      friction: 0.5,
    };

    const capability = 0.8 * 0.9 * 0.7 * 0.5; // 0.252
    const controlledExecution = 0.9 * 0.8 * 0.7 * 0.6; // 0.3024
    const expectedNumerator = 0.9 * capability * controlledExecution * 0.95 * 0.85;
    const expectedDenominator = 0.2 * 0.1 * 0.5; // 0.01
    const expectedRealAIValue = expectedNumerator / expectedDenominator;

    const output = calculateRealAIValue(input);

    assert.strictEqual(output.capability, capability);
    assert.strictEqual(output.controlledExecution, controlledExecution);
    assert.strictEqual(output.numerator, expectedNumerator);
    assert.strictEqual(output.denominator, expectedDenominator);
    assert.strictEqual(output.realAIValue, expectedRealAIValue);
  });

  it('5. rejects zero denominator factor (cost, risk, friction)', () => {
    const zeroCost = validSampleInput({ cost: 0 });
    assert.throws(
      () => calculateRealAIValue(zeroCost),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'ZERO_DENOMINATOR' &&
          err.factor === 'cost'
        );
      },
    );

    const zeroRisk = validSampleInput({ risk: 0 });
    assert.throws(
      () => calculateRealAIValue(zeroRisk),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'ZERO_DENOMINATOR' &&
          err.factor === 'risk'
        );
      },
    );

    const zeroFriction = validSampleInput({ friction: 0 });
    assert.throws(
      () => calculateRealAIValue(zeroFriction),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'ZERO_DENOMINATOR' &&
          err.factor === 'friction'
        );
      },
    );
  });

  it('6. rejects negative factor', () => {
    for (const factorName of REAL_AI_VALUE_FACTOR_NAMES) {
      const invalidInput = validSampleInput({ [factorName]: -0.1 });
      assert.throws(
        () => calculateRealAIValue(invalidInput),
        (err: unknown) => {
          return (
            err instanceof RealAIValueValidationError &&
            err.code === 'OUT_OF_RANGE' &&
            err.factor === factorName
          );
        },
      );
    }
  });

  it('7. rejects factor above allowed range (> 1.0)', () => {
    for (const factorName of REAL_AI_VALUE_FACTOR_NAMES) {
      const invalidInput = validSampleInput({ [factorName]: 1.0001 });
      assert.throws(
        () => calculateRealAIValue(invalidInput),
        (err: unknown) => {
          return (
            err instanceof RealAIValueValidationError &&
            err.code === 'OUT_OF_RANGE' &&
            err.factor === factorName
          );
        },
      );
    }
  });

  it('8. rejects NaN and Infinity', () => {
    const nanInput = validSampleInput({ intelligence: NaN });
    assert.throws(
      () => calculateRealAIValue(nanInput),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'INVALID_TYPE' &&
          err.factor === 'intelligence'
        );
      },
    );

    const posInfInput = validSampleInput({ risk: Infinity });
    assert.throws(
      () => calculateRealAIValue(posInfInput),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'INVALID_TYPE' &&
          err.factor === 'risk'
        );
      },
    );

    const negInfInput = validSampleInput({ recovery: -Infinity });
    assert.throws(
      () => calculateRealAIValue(negInfInput),
      (err: unknown) => {
        return (
          err instanceof RealAIValueValidationError &&
          err.code === 'INVALID_TYPE' &&
          err.factor === 'recovery'
        );
      },
    );
  });

  it('9. primaryBottleneck is deterministic', () => {
    // Unique minimum
    const inputWithMinMemory = validSampleInput({ memory: 0.1 });
    const output1 = calculateRealAIValue(inputWithMinMemory);
    assert.strictEqual(output1.primaryBottleneck, 'memory');

    // Tied minimum (intelligence = 0.05 and risk = 0.05). Canonical order places intelligence first.
    const inputWithTiedMin = validSampleInput({ intelligence: 0.05, risk: 0.05 });
    const output2 = calculateRealAIValue(inputWithTiedMin);
    assert.strictEqual(output2.primaryBottleneck, 'intelligence');
  });

  it('10. identical input produces exact equivalent output', () => {
    const input = validSampleInput();
    const outputA = calculateRealAIValue(input);
    const outputB = calculateRealAIValue(input);

    assert.deepStrictEqual(outputA, outputB);
    assert.strictEqual(Object.isFrozen(outputA), true);
    assert.strictEqual(Object.isFrozen(outputA.inputFactors), true);
  });
});
