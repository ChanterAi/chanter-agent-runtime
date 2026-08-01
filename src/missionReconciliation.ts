/**
 * CHANTER Agent Runtime — generic unknown-outcome reconciliation contract (P0).
 *
 * Reconciliation is what closes an ambiguity the runtime deliberately refuses
 * to close by itself. The durable claim store fails closed on active and
 * unresolved executions, and nothing in the runtime ever retries them: that is
 * the guarantee. This module adds the only sanctioned way out — an explicit,
 * authorized, evidence-bearing human decision applied by compare-and-set
 * against the exact state that decision was made about.
 *
 * What reconciliation is not:
 *
 *  - it never invokes an adapter;
 *  - it never infers a decision from elapsed time, PID, owner name or age;
 *  - it never treats missing or corrupt state as proof that no side effect
 *    occurred;
 *  - it never overwrites recorded history.
 *
 * Authority order is unchanged. Reconciliation is a controlled mutation of
 * durable authority state *after* ambiguity exists, not a mission execution
 * path:
 *
 *   mission contract
 *   -> validation / approval / policy
 *   -> durable idempotency claim      <- still the only execution authority
 *   -> adapter side effect
 *   -> durable mission result
 *
 * The immutable reconciliation record — not the run ledger — is the audit
 * evidence for the mutation. The ledger is a projection of it.
 */
import { createHash } from 'node:crypto';

import type { RuntimeEvidenceType, JsonValue } from './types.js';
import type { RuntimeMissionResult, RuntimeMissionStatus } from './missions.js';
import type { RuntimeMissionRun, RuntimeMissionRunState } from './missionRunLedger.js';
import type { RuntimeMissionDurableStateView } from './missions.js';

export const RUNTIME_RECONCILIATION_OBSERVATION_DOMAIN = 'runtime-reconciliation-observation-v1';
export const RUNTIME_RECONCILIATION_RESULT_DOMAIN = 'runtime-reconciliation-result-v1';
export const RUNTIME_RECONCILIATION_ENVELOPE_DOMAIN = 'runtime-reconciliation-envelope-v1';

/** Bound applied to every persisted free-text field. */
export const RUNTIME_RECONCILIATION_MAX_TEXT = 2_048;
/** Bound on evidence references attached to one decision. */
export const RUNTIME_RECONCILIATION_MAX_EVIDENCE = 16;
/** Default and hard ceiling for a candidate listing. Never an unbounded query. */
export const RUNTIME_RECONCILIATION_DEFAULT_LIMIT = 50;
export const RUNTIME_RECONCILIATION_MAX_LIMIT = 200;

// ---------------------------------------------------------------------------
// Candidate taxonomy
// ---------------------------------------------------------------------------

export type RuntimeReconciliationCategory =
  /** Durable claim is active; the owner may still be running. Outcome unknown. */
  | 'active_execution'
  /** Durable claim is unresolved; the outcome is unknown and nothing will retry it. */
  | 'unresolved_execution'
  /** A durable result exists but the run never reached its terminal transition. */
  | 'completed_result_ledger_incomplete'
  /** No claim and no result, but a pre-adapter run is still open at `claimed`. */
  | 'released_claim_ledger_incomplete'
  /** Claim, result and ledger disagree in a way no mechanical rule may resolve. */
  | 'state_conflict';

export type RuntimeReconciliationDecisionKind =
  | 'confirm_completed'
  | 'confirm_not_executed'
  | 'repair_projection';

/** Safe projection of the replay binding. Never carries the raw idempotency key. */
export interface RuntimeReconciliationBindingRef {
  action: string;
  workspaceId: string | null;
  accountId: string | null;
  provider: string | null;
  downstreamOperationType: string;
  payloadHash: string;
  idempotencyKeyHash: string;
  /** Persisted approval authority bound into the claim; null for nonapproval missions. */
  approvalAuthorityBindingHash: string | null;
}

export interface RuntimeReconciliationClaimRef {
  claimId: string;
  state: 'active' | 'unresolved';
  ownerId: string | null;
  acquiredAt: string;
  reason: string | null;
}

export interface RuntimeReconciliationCompletedRef {
  completedAt: string;
  status: RuntimeMissionStatus;
  /** Domain-separated digest of the durable result, for compare-and-set. */
  resultDigest: string;
}

/** One ambiguous mission, with everything needed to decide and compare-and-set. */
export interface RuntimeReconciliationCandidate {
  missionId: string;
  category: RuntimeReconciliationCategory;
  /** Deterministic fingerprint of the exact observed durable state. */
  observationToken: string;
  executionRunId: string | null;
  runState: RuntimeMissionRunState | null;
  runTerminal: boolean | null;
  runEventCount: number;
  claim: RuntimeReconciliationClaimRef | null;
  completed: RuntimeReconciliationCompletedRef | null;
  binding: RuntimeReconciliationBindingRef | null;
  /** Decisions this runtime will accept for this candidate, right now. */
  supportedDecisions: RuntimeReconciliationDecisionKind[];
  /** A resolution that acquired reconciliation authority and has not released it. */
  pendingResolutionId: string | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Decision envelope
// ---------------------------------------------------------------------------

/** Evidence backing a privileged decision. Mirrors the runtime's evidence shape. */
export interface RuntimeReconciliationEvidence {
  type: RuntimeEvidenceType;
  label: string;
  detail: string;
  source?: string;
}

export interface RuntimeReconciliationActor {
  id: string;
  kind?: 'human' | 'service';
}

/**
 * One privileged decision. Every field that reaches durable state is bounded
 * and redacted; `rationale` is recorded evidence and is never interpreted.
 */
export interface RuntimeReconciliationDecision {
  /** Stable identity. Reusing it for different content fails closed. */
  resolutionId: string;
  kind: RuntimeReconciliationDecisionKind;
  missionId: string;
  /** The exact candidate fingerprint this decision was made about. */
  observationToken: string;
  actor: RuntimeReconciliationActor;
  /** Reference to the approval that authorized this operator to decide. */
  authorityRef: string;
  reasonCode: string;
  rationale: string;
  evidence: RuntimeReconciliationEvidence[];
  decidedAt?: string;
  /** Required for `confirm_completed`: the authoritative terminal result. */
  result?: RuntimeMissionResult;
  /**
   * Only meaningful where active-claim release is supported. P0 does not
   * support it, so supplying this cannot unlock an active claim.
   */
  ownerTerminated?: { asserted: boolean; evidenceRef: string };
}

// ---------------------------------------------------------------------------
// Outcomes and errors
// ---------------------------------------------------------------------------

export type RuntimeReconciliationErrorCode =
  | 'RUNTIME_RECONCILIATION_INVALID_DECISION'
  | 'RUNTIME_RECONCILIATION_UNKNOWN_MISSION'
  | 'RUNTIME_RECONCILIATION_STALE_OBSERVATION'
  | 'RUNTIME_RECONCILIATION_DECISION_CONFLICT'
  | 'RUNTIME_RECONCILIATION_RESOLUTION_ID_REUSED'
  | 'RUNTIME_RECONCILIATION_UNSUPPORTED_DECISION'
  | 'RUNTIME_RECONCILIATION_ACTIVE_CLAIM_UNSUPPORTED'
  | 'RUNTIME_RECONCILIATION_RESULT_REQUIRED'
  | 'RUNTIME_RECONCILIATION_CLAIM_CAS_FAILED'
  | 'RUNTIME_RECONCILIATION_STATE_CORRUPTED'
  | 'RUNTIME_RECONCILIATION_STORE_UNSUPPORTED';

export type RuntimeReconciliationOutcomeKind =
  /** The decision was applied by this call. */
  | 'applied'
  /** This exact resolution had already been applied. Idempotent success. */
  | 'no_op'
  /** Observed state moved, or another decision won. Nothing was mutated. */
  | 'conflict'
  /** The envelope was not acceptable. Nothing was mutated. */
  | 'invalid'
  /** Durable state exists but cannot be trusted. Nothing was mutated. */
  | 'corrupted_state';

/** Durable, immutable record of one privileged decision and what it did. */
export interface RuntimeReconciliationRecord {
  schemaVersion: string;
  resolutionId: string;
  missionId: string;
  kind: RuntimeReconciliationDecisionKind;
  outcome: RuntimeReconciliationOutcomeKind;
  actor: RuntimeReconciliationActor;
  authorityRef: string;
  reasonCode: string;
  rationale: string;
  evidence: RuntimeReconciliationEvidence[];
  decidedAt: string;
  appliedAt: string;
  /** Process that applied the decision. Never a credential. */
  appliedBy: string;
  /** Fingerprint of durable state as observed by the decision. */
  observationToken: string;
  /** Fingerprint of durable state immediately before the mutation was applied. */
  beforeFingerprint: string;
  /** Fingerprint of durable state immediately after the mutation was applied. */
  afterFingerprint: string;
  executionRunId: string | null;
  claimId: string | null;
  /** Digest of the authoritative result, when one was committed. */
  resultDigest: string | null;
  warnings: string[];
}

export interface RuntimeReconciliationOutcome {
  kind: RuntimeReconciliationOutcomeKind;
  resolutionId: string;
  missionId: string;
  code: RuntimeReconciliationErrorCode | null;
  message: string | null;
  warnings: string[];
  /** The immutable record, when one was written. */
  record: RuntimeReconciliationRecord | null;
}

/**
 * Injectable reconciliation seam. Read methods fail closed by throwing on
 * untrusted durable state, exactly like the stores they read; `resolve` returns
 * a truthful outcome instead, matching `executeMission`'s convention.
 */
export interface RuntimeMissionReconciler {
  listCandidates(options?: { limit?: number }): RuntimeReconciliationCandidate[];
  inspectMission(missionId: string): RuntimeReconciliationCandidate | undefined;
  resolve(decision: RuntimeReconciliationDecision): RuntimeReconciliationOutcome;
  getResolution(resolutionId: string): RuntimeReconciliationRecord | undefined;
  listResolutionsByMission(missionId: string): RuntimeReconciliationRecord[];
}

// ---------------------------------------------------------------------------
// Deterministic fingerprints
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(',')}}`;
}

function domainDigest(domain: string, value: unknown): string {
  return createHash('sha256').update(`${domain}\n${canonicalJson(value)}`).digest('hex');
}

/** Stable digest of an authoritative mission result, for compare-and-set. */
export function createReconciliationResultDigest(result: RuntimeMissionResult): string {
  return domainDigest(RUNTIME_RECONCILIATION_RESULT_DOMAIN, result as unknown as JsonValue);
}

/**
 * Stable digest of *what was decided*, so one resolution id cannot mean two
 * things. `observationToken` is deliberately excluded: it is a precondition the
 * decision was checked against, not part of the decision itself. Including it
 * would make an honest resubmission of the same decision — after the state it
 * described has already been resolved by that very decision — look like a
 * different one.
 */
export function createReconciliationEnvelopeDigest(decision: RuntimeReconciliationDecision): string {
  return domainDigest(RUNTIME_RECONCILIATION_ENVELOPE_DOMAIN, {
    resolutionId: decision.resolutionId,
    kind: decision.kind,
    missionId: decision.missionId,
    actorId: decision.actor.id,
    authorityRef: decision.authorityRef,
    reasonCode: decision.reasonCode,
    resultDigest: decision.result ? createReconciliationResultDigest(decision.result) : null,
  });
}

/**
 * Fingerprint of exactly the durable authority state a decision was made
 * about. Any change to the claim identity/state, to the committed result, or
 * to the run's recorded history changes it, which is what makes a stale
 * decision detectable rather than merely unlikely.
 */
export function createReconciliationObservationToken(input: {
  missionId: string;
  claim: { claimId: string; state: 'active' | 'unresolved' } | null;
  completedResultDigest: string | null;
  executionRunId: string | null;
  runEventCount: number;
  approvalAuthorityBindingHash?: string | null;
}): string {
  const approvalAuthorityBindingHash = input.approvalAuthorityBindingHash ?? null;
  return domainDigest(RUNTIME_RECONCILIATION_OBSERVATION_DOMAIN, {
    missionId: input.missionId,
    claimId: input.claim?.claimId ?? null,
    claimState: input.claim?.state ?? null,
    completedResultDigest: input.completedResultDigest,
    executionRunId: input.executionRunId,
    runEventCount: input.runEventCount,
    // Preserve the exact v1 token material for legacy and nonapproval claims.
    ...(approvalAuthorityBindingHash === null ? {} : { approvalAuthorityBindingHash }),
  });
}

// ---------------------------------------------------------------------------
// Pure classification
// ---------------------------------------------------------------------------

/**
 * Picks the run that holds execution authority, using the same rule as the
 * ledger: `failed` and `refused` gave authority back, everything else kept it.
 * More than one is a conflict no mechanical rule may resolve.
 */
function selectExecutionRuns(runs: readonly RuntimeMissionRun[]): RuntimeMissionRun[] {
  return runs.filter((run) => run.execution && run.state !== 'failed' && run.state !== 'refused');
}

export interface ClassifyReconciliationInput {
  state: RuntimeMissionDurableStateView;
  runs: readonly RuntimeMissionRun[];
  pendingResolutionId?: string | null;
}

/**
 * Classifies one mission. Pure: given the same durable state and runs it always
 * produces the same category, token and supported decisions. Returns
 * `undefined` for a healthy mission that needs no reconciliation.
 *
 * P0 refuses every decision on an `active_execution`. The store exposes no
 * owner-liveness proof — `ownerId` is `hostname#pid`, which PID reuse and host
 * changes make unusable as one — so releasing an active claim would rest on an
 * unverifiable human assertion. If that assertion were wrong the owner would
 * still be inside the adapter, and a corrected retry would be a genuine
 * duplicate execution. Refusing is the only answer that preserves at-most-once.
 */
export function classifyReconciliationCandidate(
  input: ClassifyReconciliationInput
): RuntimeReconciliationCandidate | undefined {
  const { state, runs } = input;
  const warnings: string[] = [];
  const executionRuns = selectExecutionRuns(runs);
  const run = executionRuns[0] ?? null;

  const completedRef: RuntimeReconciliationCompletedRef | null = state.completed
    ? {
      completedAt: state.completed.completedAt,
      status: state.completed.result.status,
      resultDigest: createReconciliationResultDigest(state.completed.result),
    }
    : null;
  const bindingSource = state.claim?.binding ?? state.completed?.binding ?? null;
  const binding: RuntimeReconciliationBindingRef | null = bindingSource
    ? {
      action: bindingSource.action,
      workspaceId: bindingSource.workspaceId,
      accountId: bindingSource.accountId,
      provider: bindingSource.provider,
      downstreamOperationType: bindingSource.downstreamOperationType,
      payloadHash: bindingSource.payloadHash,
      approvalAuthorityBindingHash: bindingSource.approvalAuthorityBindingHash ?? null,
      // The raw caller key is never carried into a candidate.
      idempotencyKeyHash: createHash('sha256')
        .update(`runtime-mission-run-idempotency-key-v1 ${bindingSource.idempotencyKey}`)
        .digest('hex'),
    }
    : null;

  const build = (
    category: RuntimeReconciliationCategory,
    supportedDecisions: RuntimeReconciliationDecisionKind[]
  ): RuntimeReconciliationCandidate => ({
    missionId: state.missionId,
    category,
    observationToken: createReconciliationObservationToken({
      missionId: state.missionId,
      claim: state.claim ? { claimId: state.claim.claimId, state: state.claim.state } : null,
      completedResultDigest: completedRef?.resultDigest ?? null,
      executionRunId: run?.runId ?? null,
      runEventCount: run?.events.length ?? 0,
      approvalAuthorityBindingHash: binding?.approvalAuthorityBindingHash ?? null,
    }),
    executionRunId: run?.runId ?? null,
    runState: run?.state ?? null,
    runTerminal: run?.terminal ?? null,
    runEventCount: run?.events.length ?? 0,
    claim: state.claim
      ? {
        claimId: state.claim.claimId,
        state: state.claim.state,
        ownerId: state.claim.ownerId,
        acquiredAt: state.claim.acquiredAt,
        reason: state.claim.reason,
      }
      : null,
    completed: completedRef,
    binding,
    supportedDecisions,
    pendingResolutionId: input.pendingResolutionId ?? null,
    warnings,
  });

  if (executionRuns.length > 1) {
    warnings.push(
      `${executionRuns.length} runs hold execution authority for this mission; at-most-once cannot be proven mechanically.`
    );
    return build('state_conflict', []);
  }

  if (state.claim?.state === 'active') {
    warnings.push(
      'The durable claim is active. P0 has no owner-liveness proof, so no decision may release it.'
    );
    return build('active_execution', []);
  }

  if (state.claim?.state === 'unresolved') {
    if (state.completed) {
      warnings.push('An unresolved claim and a committed result both exist; they disagree.');
      return build('state_conflict', []);
    }
    if (!run) {
      warnings.push('An unresolved claim exists with no run holding execution authority.');
      return build('state_conflict', []);
    }
    if (run.state === 'reconciling') {
      warnings.push('A reconciliation is already in progress for this run.');
      return build('unresolved_execution', ['confirm_completed', 'confirm_not_executed']);
    }
    if (run.state !== 'unresolved') {
      warnings.push(
        `The claim is unresolved but its run is "${run.state}"; the run never recorded its unresolved outcome.`
      );
      return build('state_conflict', []);
    }
    return build('unresolved_execution', ['confirm_completed', 'confirm_not_executed']);
  }

  // No claim from here on: authority is not held by anyone.
  if (state.completed) {
    if (run && !run.terminal && run.events[run.events.length - 1]?.type === 'result_persisted') {
      return build('completed_result_ledger_incomplete', ['repair_projection']);
    }
    if (run && run.state === 'reconciling') {
      warnings.push('A reconciliation is already in progress for this run.');
      return build('completed_result_ledger_incomplete', ['repair_projection']);
    }
    return undefined;
  }

  if (run && run.state === 'claimed') {
    // The store proves no claim and no result, and the run never reached
    // `adapter_started`, so no side effect can have started.
    return build('released_claim_ledger_incomplete', ['repair_projection']);
  }
  if (run && !run.terminal && run.state !== 'received') {
    warnings.push(
      `No durable claim or result exists, but the run is still open at "${run.state}"; adapter entry cannot be excluded.`
    );
    return build('state_conflict', []);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Envelope validation
// ---------------------------------------------------------------------------

export interface RuntimeReconciliationValidationIssue {
  field: string;
  message: string;
}

const EVIDENCE_TYPES: ReadonlySet<string> = new Set<RuntimeEvidenceType>([
  'file', 'log', 'artifact', 'command_output', 'url', 'note',
]);
/** Rejects C0 controls and DEL without needing an escaped regex literal. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function requireText(
  value: unknown,
  field: string,
  issues: RuntimeReconciliationValidationIssue[]
): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    issues.push({ field, message: `${field} must be a non-blank string.` });
    return;
  }
  if (value.length > RUNTIME_RECONCILIATION_MAX_TEXT) {
    issues.push({ field, message: `${field} exceeds ${RUNTIME_RECONCILIATION_MAX_TEXT} characters.` });
  }
  if (hasControlCharacter(value)) {
    issues.push({ field, message: `${field} contains unsafe control characters.` });
  }
}

/**
 * Validates one decision envelope. Blank actor, authority reference, reason or
 * evidence are rejected: a privileged mutation with no attributable author and
 * no evidence is not an audit trail.
 */
export function validateReconciliationDecision(
  decision: RuntimeReconciliationDecision
): RuntimeReconciliationValidationIssue[] {
  const issues: RuntimeReconciliationValidationIssue[] = [];
  requireText(decision.resolutionId, 'resolutionId', issues);
  requireText(decision.missionId, 'missionId', issues);
  requireText(decision.observationToken, 'observationToken', issues);
  requireText(decision.actor?.id, 'actor.id', issues);
  requireText(decision.authorityRef, 'authorityRef', issues);
  requireText(decision.reasonCode, 'reasonCode', issues);
  requireText(decision.rationale, 'rationale', issues);

  if (
    decision.kind !== 'confirm_completed'
    && decision.kind !== 'confirm_not_executed'
    && decision.kind !== 'repair_projection'
  ) {
    issues.push({ field: 'kind', message: 'Unsupported reconciliation decision kind.' });
  }
  if (decision.actor?.kind !== undefined && decision.actor.kind !== 'human' && decision.actor.kind !== 'service') {
    issues.push({ field: 'actor.kind', message: 'actor.kind must be "human" or "service".' });
  }
  if (!Array.isArray(decision.evidence) || decision.evidence.length === 0) {
    issues.push({ field: 'evidence', message: 'At least one evidence reference is required.' });
  } else if (decision.evidence.length > RUNTIME_RECONCILIATION_MAX_EVIDENCE) {
    issues.push({ field: 'evidence', message: `At most ${RUNTIME_RECONCILIATION_MAX_EVIDENCE} evidence references are allowed.` });
  } else {
    decision.evidence.forEach((evidence, index) => {
      if (!EVIDENCE_TYPES.has(evidence?.type)) {
        issues.push({ field: `evidence[${index}].type`, message: 'Unsupported evidence type.' });
      }
      requireText(evidence?.label, `evidence[${index}].label`, issues);
      requireText(evidence?.detail, `evidence[${index}].detail`, issues);
      if (evidence?.source !== undefined) requireText(evidence.source, `evidence[${index}].source`, issues);
    });
  }
  if (decision.decidedAt !== undefined && Number.isNaN(Date.parse(decision.decidedAt))) {
    issues.push({ field: 'decidedAt', message: 'decidedAt must be a valid ISO-8601 timestamp.' });
  }
  if (decision.kind === 'confirm_completed') {
    const result = decision.result;
    if (!result || typeof result !== 'object') {
      issues.push({ field: 'result', message: 'confirm_completed requires the authoritative mission result.' });
    } else {
      if (result.missionId !== decision.missionId) {
        issues.push({ field: 'result.missionId', message: 'result.missionId must match the mission being reconciled.' });
      }
      if (result.status !== 'succeeded' && result.status !== 'duplicate') {
        issues.push({
          field: 'result.status',
          message: 'A confirmed-completed result must be "succeeded" or "duplicate".',
        });
      }
    }
  } else if (decision.result !== undefined) {
    issues.push({ field: 'result', message: 'Only confirm_completed may carry an authoritative result.' });
  }
  return issues;
}
