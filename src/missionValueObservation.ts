/**
 * CHANTER Agent Runtime — Mission Real AI Value Observation P0.
 *
 * Produces a non-authoritative, informational Real AI Value observation
 * bound to a canonical RuntimeMissionResult identity.
 *
 * The observation does not alter any runtime behavior — it cannot reject,
 * approve, retry, complete, or schedule a mission. No execution path may
 * branch on the calculated value in P0.
 */

import {
  calculateRealAIValue,
  type RealAIValueInput,
  type RealAIValueOutput,
} from './realAIValueContract.js';
import type { RuntimeMissionResult } from './missions.js';

// ---------------------------------------------------------------------------
// Schema version
// ---------------------------------------------------------------------------

export const MISSION_VALUE_OBSERVATION_VERSION = 'mission-real-ai-value-observation/v1' as const;

// ---------------------------------------------------------------------------
// Authority marker
// ---------------------------------------------------------------------------

/**
 * Explicit authority level for a value observation.
 *
 * `'non-authoritative'` — informational only. The observation must not be
 * used as an input to any runtime policy, gating, ranking, or scheduling
 * decision.
 */
export type MissionValueObservationAuthority = 'non-authoritative';

// ---------------------------------------------------------------------------
// Mission identity binding
// ---------------------------------------------------------------------------

/**
 * The narrowest canonical mission identity extracted from
 * RuntimeMissionResult. Contains only the fields needed to bind
 * the observation to an existing mission result.
 */
export interface MissionValueObservationMissionRef {
  missionId: string;
  traceId: string;
  product: string;
  action: string;
}

// ---------------------------------------------------------------------------
// Observation type
// ---------------------------------------------------------------------------

/**
 * A non-authoritative Real AI Value observation for a completed mission.
 *
 * This is a pure data record — it carries no behavior, triggers no side
 * effects, and must not influence any runtime control flow.
 */
export interface MissionRealAIValueObservation {
  /** Schema / version identifier for this observation shape. */
  observationVersion: typeof MISSION_VALUE_OBSERVATION_VERSION;

  /** Canonical mission identity this observation is bound to. */
  mission: MissionValueObservationMissionRef;

  /** The complete Real AI Value calculation output. */
  value: RealAIValueOutput;

  /** Explicit marker that this observation is non-authoritative. */
  authority: MissionValueObservationAuthority;
}

// ---------------------------------------------------------------------------
// Construction input
// ---------------------------------------------------------------------------

/**
 * Input required to create a mission value observation.
 *
 * The caller must supply all factor values explicitly — the function
 * will not infer, default, or impute any missing factor.
 */
export interface CreateMissionValueObservationInput {
  missionId: string;
  traceId: string;
  product: string;
  action: string;
  factors: RealAIValueInput;
}

// ---------------------------------------------------------------------------
// Construction function
// ---------------------------------------------------------------------------

/**
 * Creates a mission-linked Real AI Value observation.
 *
 * Delegates to the existing `calculateRealAIValue` for all validation
 * and computation — if the factors are invalid, the existing
 * `RealAIValueValidationError` propagates unchanged.
 *
 * @throws {RealAIValueValidationError} if any factor input is invalid.
 */
export function createMissionValueObservation(
  input: CreateMissionValueObservationInput,
): MissionRealAIValueObservation {
  if (!input || typeof input !== 'object') {
    throw new TypeError('createMissionValueObservation requires a valid input object.');
  }

  if (typeof input.missionId !== 'string' || input.missionId.length === 0) {
    throw new TypeError('missionId must be a non-empty string.');
  }

  if (typeof input.traceId !== 'string' || input.traceId.length === 0) {
    throw new TypeError('traceId must be a non-empty string.');
  }

  if (typeof input.product !== 'string' || input.product.length === 0) {
    throw new TypeError('product must be a non-empty string.');
  }

  if (typeof input.action !== 'string' || input.action.length === 0) {
    throw new TypeError('action must be a non-empty string.');
  }

  // Delegate all factor validation and calculation to the existing contract.
  const value = calculateRealAIValue(input.factors);

  return Object.freeze({
    observationVersion: MISSION_VALUE_OBSERVATION_VERSION,
    mission: Object.freeze({
      missionId: input.missionId,
      traceId: input.traceId,
      product: input.product,
      action: input.action,
    }),
    value,
    authority: 'non-authoritative' as const,
  });
}

// ---------------------------------------------------------------------------
// Attachment helper
// ---------------------------------------------------------------------------

/**
 * Attaches a mission Real AI Value observation to a completed RuntimeMissionResult.
 *
 * Reuses `createMissionValueObservation` directly for all factor validation
 * and calculation — if factors are invalid, existing `RealAIValueValidationError`
 * propagates unchanged.
 *
 * @throws {TypeError} if input result is missing/invalid or observation mission reference mismatches.
 * @throws {RealAIValueValidationError} if factor input is invalid.
 */
export function attachMissionValueObservation(
  result: RuntimeMissionResult,
  factorsOrObservation: RealAIValueInput | MissionRealAIValueObservation,
): RuntimeMissionResult {
  if (!result || typeof result !== 'object') {
    throw new TypeError('attachMissionValueObservation requires a valid RuntimeMissionResult.');
  }

  let observation: MissionRealAIValueObservation;

  if (
    factorsOrObservation &&
    typeof factorsOrObservation === 'object' &&
    'observationVersion' in factorsOrObservation &&
    'value' in factorsOrObservation
  ) {
    const obs = factorsOrObservation as MissionRealAIValueObservation;
    if (
      obs.mission.missionId !== result.missionId ||
      obs.mission.traceId !== result.traceId ||
      obs.mission.product !== result.product ||
      obs.mission.action !== result.action
    ) {
      throw new TypeError(
        'Mission reference in value observation does not match the target RuntimeMissionResult.',
      );
    }
    observation = obs;
  } else {
    observation = createMissionValueObservation({
      missionId: result.missionId,
      traceId: result.traceId,
      product: result.product,
      action: result.action,
      factors: factorsOrObservation as RealAIValueInput,
    });
  }

  return Object.freeze({
    ...result,
    valueObservation: observation,
  });
}

