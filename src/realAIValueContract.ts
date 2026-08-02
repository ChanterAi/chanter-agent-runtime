/**
 * CHANTER Agent Runtime — Executable Real AI Value Contract P0
 *
 * Evaluates the canonical formula:
 *
 *   RealAIValue = (CorrectObjective * Capability * ControlledExecution * Verification * Learning)
 *                 --------------------------------------------------------------------------------
 *                                           (Cost * Risk * Friction)
 *
 * where:
 *   Capability = Intelligence * Tools * Memory * Context
 *   ControlledExecution = Orchestration * Persistence * Recovery * HumanAuthority
 */

export const REAL_AI_VALUE_CALCULATION_VERSION = 'real-ai-value/v1' as const;

export const REAL_AI_VALUE_FACTOR_NAMES = [
  'correctObjective',
  'intelligence',
  'tools',
  'memory',
  'context',
  'orchestration',
  'persistence',
  'recovery',
  'humanAuthority',
  'verification',
  'learning',
  'cost',
  'risk',
  'friction',
] as const;

export type RealAIValueFactorName = (typeof REAL_AI_VALUE_FACTOR_NAMES)[number];

export interface RealAIValueInput {
  correctObjective: number;
  intelligence: number;
  tools: number;
  memory: number;
  context: number;
  orchestration: number;
  persistence: number;
  recovery: number;
  humanAuthority: number;
  verification: number;
  learning: number;
  cost: number;
  risk: number;
  friction: number;
}

export interface RealAIValueOutput {
  version: typeof REAL_AI_VALUE_CALCULATION_VERSION;
  inputFactors: RealAIValueInput;
  capability: number;
  controlledExecution: number;
  numerator: number;
  denominator: number;
  realAIValue: number;
  primaryBottleneck: RealAIValueFactorName;
}

export type RealAIValueErrorCode =
  | 'INVALID_INPUT'
  | 'MISSING_FACTOR'
  | 'INVALID_TYPE'
  | 'OUT_OF_RANGE'
  | 'ZERO_DENOMINATOR';

export class RealAIValueValidationError extends Error {
  readonly code: RealAIValueErrorCode;
  readonly factor?: RealAIValueFactorName;

  constructor(message: string, code: RealAIValueErrorCode, factor?: RealAIValueFactorName) {
    super(message);
    this.name = 'RealAIValueValidationError';
    this.code = code;
    this.factor = factor;
  }
}

const DENOMINATOR_FACTORS = new Set<RealAIValueFactorName>(['cost', 'risk', 'friction']);

export function calculateCapability(
  intelligence: number,
  tools: number,
  memory: number,
  context: number,
): number {
  return intelligence * tools * memory * context;
}

export function calculateControlledExecution(
  orchestration: number,
  persistence: number,
  recovery: number,
  humanAuthority: number,
): number {
  return orchestration * persistence * recovery * humanAuthority;
}

export function calculateRealAIValue(input: RealAIValueInput): RealAIValueOutput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RealAIValueValidationError(
      'Input must be a valid non-null object.',
      'INVALID_INPUT',
    );
  }

  for (const factorName of REAL_AI_VALUE_FACTOR_NAMES) {
    if (!(factorName in input)) {
      throw new RealAIValueValidationError(
        `Missing required input factor '${factorName}'.`,
        'MISSING_FACTOR',
        factorName,
      );
    }

    const val = input[factorName];

    if (typeof val !== 'number' || !Number.isFinite(val) || Number.isNaN(val)) {
      throw new RealAIValueValidationError(
        `Factor '${factorName}' must be a finite number. Received: ${String(val)}.`,
        'INVALID_TYPE',
        factorName,
      );
    }

    if (val < 0) {
      throw new RealAIValueValidationError(
        `Factor '${factorName}' cannot be negative. Received: ${val}.`,
        'OUT_OF_RANGE',
        factorName,
      );
    }

    if (val > 1) {
      throw new RealAIValueValidationError(
        `Factor '${factorName}' cannot exceed 1.0. Received: ${val}.`,
        'OUT_OF_RANGE',
        factorName,
      );
    }

    if (DENOMINATOR_FACTORS.has(factorName) && val === 0) {
      throw new RealAIValueValidationError(
        `Denominator factor '${factorName}' must be strictly greater than 0. Received: 0.`,
        'ZERO_DENOMINATOR',
        factorName,
      );
    }
  }

  const capability = calculateCapability(
    input.intelligence,
    input.tools,
    input.memory,
    input.context,
  );

  const controlledExecution = calculateControlledExecution(
    input.orchestration,
    input.persistence,
    input.recovery,
    input.humanAuthority,
  );

  const numerator =
    input.correctObjective *
    capability *
    controlledExecution *
    input.verification *
    input.learning;

  const denominator = input.cost * input.risk * input.friction;

  const realAIValue = numerator / denominator;

  let primaryBottleneck: RealAIValueFactorName = REAL_AI_VALUE_FACTOR_NAMES[0];
  let minVal = input[primaryBottleneck];

  for (const factorName of REAL_AI_VALUE_FACTOR_NAMES) {
    if (input[factorName] < minVal) {
      minVal = input[factorName];
      primaryBottleneck = factorName;
    }
  }

  const inputFactors: RealAIValueInput = Object.freeze({
    correctObjective: input.correctObjective,
    intelligence: input.intelligence,
    tools: input.tools,
    memory: input.memory,
    context: input.context,
    orchestration: input.orchestration,
    persistence: input.persistence,
    recovery: input.recovery,
    humanAuthority: input.humanAuthority,
    verification: input.verification,
    learning: input.learning,
    cost: input.cost,
    risk: input.risk,
    friction: input.friction,
  });

  return Object.freeze({
    version: REAL_AI_VALUE_CALCULATION_VERSION,
    inputFactors,
    capability,
    controlledExecution,
    numerator,
    denominator,
    realAIValue,
    primaryBottleneck,
  });
}
