/**
 * CHANTER Agent Runtime — Agent Run Ledger contract for mission execution (P0).
 *
 * This is the runtime's own evidence surface over one real mission execution.
 * It is deliberately *not* `agentRunLedger.ts`: that module is the canonical
 * Operator-facing wire projection, whose entry shape is closed (unknown fields
 * are rejected) and therefore cannot carry the mission id, the replay binding,
 * or the claim lifecycle this slice must record. The two are complementary —
 * a later slice can project the runs recorded here onto that wire contract.
 *
 * Authority model. The ledger is a *projection*, never an authority:
 *
 *   mission contract
 *   -> validation / approval / policy
 *   -> durable idempotency claim      <- the only execution authority
 *   -> adapter side effect
 *   -> durable mission result
 *   -> ledger terminal transition
 *
 * The ledger never authorizes an adapter call, never converts an unresolved
 * claim into permission to retry, and never reports `completed` before the
 * durable mission result is committed (see `assertMissionRunTransition`).
 *
 * Lifecycle mapping. The required conceptual labels map onto this event
 * vocabulary one-for-one, with no invented state:
 *
 *   received                -> 'received'
 *   validated               -> (implicit: any event after 'received')
 *   refused                 -> 'refused'
 *   claim_acquired          -> 'claim_acquired'
 *   replayed                -> 'replayed'
 *   claim_blocked           -> 'claim_blocked'
 *   adapter_started         -> 'adapter_started'
 *   adapter_returned        -> 'adapter_returned'
 *   adapter_threw           -> 'adapter_threw'
 *   process_interrupted     -> (no event: proven by a nonterminal run whose
 *                              last event is 'adapter_started')
 *   result_persisted        -> 'result_persisted'
 *   persistence_failed      -> 'persistence_failed'
 *   completed               -> 'completed'
 *   failed_known            -> 'failed_known'
 *   unresolved              -> 'unresolved'
 *
 * `process_interrupted` is deliberately not an event. A process that dies
 * mid-adapter cannot write anything, so inventing an event for it would make
 * the ledger claim knowledge it does not have. Interruption is instead proven
 * by absence: the run remains nonterminal in state `executing`.
 */
import { createHash } from 'node:crypto';

import type { RuntimeProduct } from './types.js';
import type { RuntimeMissionStatus } from './missions.js';

/**
 * Domain-separated digest of a caller's idempotency key. The ledger persists
 * this instead of the key itself, so a key a caller derived from a secret can
 * never land in run evidence while the binding stays exactly comparable.
 */
export function createMissionRunIdempotencyKeyHash(key: string): string {
  return createHash('sha256').update(`runtime-mission-run-idempotency-key-v1 ${key}`).digest('hex');
}

/** Ordered lifecycle transitions recorded for one mission run. */
export type RuntimeMissionRunEventType =
  | 'received'
  | 'approval_pending'
  | 'approval_resume_requested'
  | 'refused'
  | 'replayed'
  | 'claim_blocked'
  | 'claim_acquired'
  | 'approval_authority_accepted'
  | 'approval_authority_refused'
  | 'adapter_started'
  | 'adapter_returned'
  | 'adapter_threw'
  | 'result_persisted'
  | 'persistence_failed'
  | 'completed'
  | 'failed_known'
  | 'unresolved'
  // -- Reconciliation (P0). Appended by an explicit authorized decision, never
  // by mission execution, and never by elapsed time. --
  | 'reconciliation_started'
  | 'reconciliation_completed'
  | 'reconciliation_released'
  | 'projection_repaired';

/**
 * Coarse head state derived from a run's last event. The event history keeps
 * the precision; this is the smallest coherent summary for a reader.
 */
export type RuntimeMissionRunState =
  | 'received'
  | 'approval_pending'
  | 'refused'
  | 'replayed'
  | 'blocked'
  | 'claimed'
  | 'executing'
  | 'reconciling'
  | 'completed'
  | 'failed'
  | 'unresolved';

/** Correlation scope. Opaque product identifiers are preserved byte-for-byte. */
export interface RuntimeMissionRunScope {
  product: RuntimeProduct;
  action: string;
  traceId: string;
  actorId: string;
  tenantUserId: string;
  workspaceId: string | null;
  accountId: string | null;
  provider: string | null;
}

/**
 * Safe reference to the durable idempotency binding. The caller's raw
 * idempotency key is never persisted here — only a domain-separated digest of
 * it — so the ledger cannot leak a key that a caller derived from a secret.
 */
export interface RuntimeMissionRunClaimRef {
  idempotencyKeyHash: string;
  payloadHash: string;
  downstreamOperationType: string;
  /** Null for missions that do not require persisted approval authority. */
  approvalAuthorityBindingHash: string | null;
  /** Present once durable execution authority was actually acquired. */
  claimId: string | null;
}

/**
 * Safe projection of the persisted approval authority used by this run.
 *
 * This record is evidence only. The immutable checkpoint and observation,
 * current repository inspection, and durable mission claim remain the sources
 * of truth for the execution decision.
 */
export interface RuntimeMissionRunApprovalAuthorityRef {
  checkpointId: string;
  approvalRequestId: string;
  manifestHash: string;
  observationHash: string | null;
  bindingHash: string | null;
  /** Content-derived identity of the inspected checkout. */
  repositoryId: string;
  expectedHead: string;
  /** Content hash of the immutable evidence record for this transition. */
  evidenceHash: string;
  /** Deterministic refusal signature; null unless an authority guard refused. */
  refusalSignature: string | null;
}

/** Bounded, redacted explanation attached to a transition. */
export interface RuntimeMissionRunDetail {
  code: string;
  message: string;
}

/** Terminal mission outcome summary. Never the full result payload. */
export interface RuntimeMissionRunResultRef {
  status: RuntimeMissionStatus;
  completedAt: string;
  durationMs: number;
}

/**
 * Points at the immutable reconciliation record that authorized this
 * transition. The record, not this projection, is the audit evidence.
 */
export interface RuntimeMissionRunReconciliationRef {
  resolutionId: string;
  decision: 'confirm_completed' | 'confirm_not_executed' | 'repair_projection';
  actorId: string;
  reasonCode: string;
}

/** One durably published, ordered lifecycle transition. */
export interface RuntimeMissionRunEvent {
  runId: string;
  missionId: string;
  /** Starts at 1 and increments by exactly one. */
  sequence: number;
  eventId: string;
  type: RuntimeMissionRunEventType;
  recordedAt: string;
  /** Host#pid of the process that wrote this event. Never a credential. */
  ownerId: string;
  scope: RuntimeMissionRunScope;
  claim: RuntimeMissionRunClaimRef | null;
  detail: RuntimeMissionRunDetail | null;
  result: RuntimeMissionRunResultRef | null;
  /** Set on 'replayed': the execution run whose result was returned instead. */
  replayedFromRunId: string | null;
  /**
   * Set on persisted-approval transitions. Absent on legacy records so their
   * original integrity digest remains verifiable before read-time normalization.
   */
  approvalAuthority?: RuntimeMissionRunApprovalAuthorityRef | null;
  /**
   * Set on reconciliation transitions. Absent (rather than null) on events
   * written before reconciliation existed; those digests stay valid because the
   * digest covers exactly the fields the writer stored.
   */
  reconciliation?: RuntimeMissionRunReconciliationRef | null;
}

/** Reconstructed run: stable identity, derived head state, ordered history. */
export interface RuntimeMissionRun {
  runId: string;
  missionId: string;
  state: RuntimeMissionRunState;
  terminal: boolean;
  /** True once this run acquired durable execution authority. */
  execution: boolean;
  scope: RuntimeMissionRunScope;
  createdAt: string;
  updatedAt: string;
  events: RuntimeMissionRunEvent[];
}

/** One transition a caller asks the ledger to append. */
export interface RuntimeMissionRunTransition {
  type: RuntimeMissionRunEventType;
  claim?: RuntimeMissionRunClaimRef | null;
  detail?: RuntimeMissionRunDetail | null;
  result?: RuntimeMissionRunResultRef | null;
  replayedFromRunId?: string | null;
  approvalAuthority?: RuntimeMissionRunApprovalAuthorityRef | null;
  reconciliation?: RuntimeMissionRunReconciliationRef | null;
}

/** Identity supplied when a run is opened. `runId` is assigned by the ledger. */
export interface RuntimeMissionRunBegin {
  missionId: string;
  scope: RuntimeMissionRunScope;
}

/** Append-only writer for exactly one run. */
export interface RuntimeMissionRunHandle {
  readonly runId: string;
  /** Throws on any failure. Callers decide whether that must fail the mission closed. */
  record(transition: RuntimeMissionRunTransition): void;
}

/**
 * Injectable ledger seam. `executeMission` depends on this interface only, so
 * mission execution is never coupled to a filesystem path.
 */
export interface RuntimeMissionRunLedger {
  /** Opens a run and durably records its `received` transition. */
  beginRun(input: RuntimeMissionRunBegin): RuntimeMissionRunHandle;
  /**
   * Reopens an existing run to append further transitions, seeding its history
   * from disk. Reconciliation is the only caller: mission execution always owns
   * a fresh handle. Throws when the run is missing or cannot be trusted.
   */
  appendToRun(runId: string): RuntimeMissionRunHandle;
  /**
   * Fails closed by throwing when run state exists but cannot be trusted.
   * Returning `undefined` must mean "no such run", never "unreadable run".
   */
  getRun(runId: string): RuntimeMissionRun | undefined;
  listRunsByMission(missionId: string): RuntimeMissionRun[];
  /**
   * Every mission that has at least one run, in deterministic order. This is
   * how reconciliation discovers candidates: a mission that reached durable
   * authority always recorded a run first.
   */
  listMissionIds(): string[];
  /**
   * The single run that acquired execution authority and never gave it back.
   *
   * Two terminal states give authority back, and both are reachable only when
   * the adapter was never entered: `failed` (the adapter reported a known
   * failure with no side effect) and `refused` (the caller surrendered the
   * claim because it could not record the run). A corrected retry after either
   * is a legitimate second real execution, and both runs stay in the history.
   * Every other outcome — completed, unresolved, or still executing — consumed
   * authority. Finding more than one of those is an at-most-once violation, and
   * it must throw rather than be silently resolved to one of them.
   */
  findExecutionRun(missionId: string): RuntimeMissionRun | undefined;
}

const STATE_BY_EVENT: Readonly<Record<RuntimeMissionRunEventType, RuntimeMissionRunState>> = {
  received: 'received',
  approval_pending: 'approval_pending',
  approval_resume_requested: 'received',
  refused: 'refused',
  replayed: 'replayed',
  claim_blocked: 'blocked',
  claim_acquired: 'claimed',
  approval_authority_accepted: 'claimed',
  approval_authority_refused: 'claimed',
  adapter_started: 'executing',
  adapter_returned: 'executing',
  adapter_threw: 'executing',
  result_persisted: 'executing',
  persistence_failed: 'executing',
  completed: 'completed',
  failed_known: 'failed',
  unresolved: 'unresolved',
  reconciliation_started: 'reconciling',
  reconciliation_completed: 'reconciling',
  reconciliation_released: 'reconciling',
  projection_repaired: 'reconciling',
};

/**
 * Terminal for *execution* purposes. `unresolved` stays terminal — no execution
 * follows it — but it is the one state an explicit reconciliation decision may
 * append to, because "unresolved" is precisely the state that means "this needs
 * a decision". That single exception lives in the transition table below.
 */
const TERMINAL_EVENTS: ReadonlySet<RuntimeMissionRunEventType> = new Set([
  'approval_pending',
  'refused',
  'replayed',
  'claim_blocked',
  'completed',
  'failed_known',
  'unresolved',
]);

/**
 * Allowed ordered edges.
 *
 * `received -> adapter_started` exists for actions that carry no idempotency
 * binding (reads): they never claim and have no durable result to persist.
 * This event-only table also retains `claim_acquired -> adapter_started` for
 * non-approval compatibility. The durable ledger's content-aware validation
 * requires an approval-bound claim to record `approval_authority_accepted`
 * immediately before adapter entry.
 * `adapter_returned -> completed` is the terminal edge for exactly those runs
 * and is rejected for any run that acquired a claim — a claimed run must reach
 * `result_persisted` first, which is what makes "success is terminal only
 * after durable result persistence" an enforced invariant rather than a
 * convention.
 */
const ALLOWED_EVENT_TRANSITIONS: Readonly<
  Record<RuntimeMissionRunEventType, readonly RuntimeMissionRunEventType[]>
> = {
  received: [
    'approval_pending',
    'approval_resume_requested',
    'refused',
    'replayed',
    'claim_blocked',
    'claim_acquired',
    'adapter_started',
  ],
  approval_pending: [],
  approval_resume_requested: ['refused', 'replayed', 'claim_blocked', 'claim_acquired'],
  // `claim_acquired -> refused` gives back proven-unexecuted authority.
  // `claim_acquired -> unresolved` is reserved by durable content validation
  // for an approval-bound pre-adapter persistence failure whose exact claim was
  // moved to unresolved. There is deliberately no refused edge out of
  // `adapter_started` — once entered, no outcome is "never executed".
  claim_acquired: [
    'approval_authority_accepted',
    'approval_authority_refused',
    'adapter_started',
    'refused',
    'unresolved',
    'projection_repaired',
  ],
  approval_authority_accepted: ['adapter_started', 'refused', 'unresolved'],
  approval_authority_refused: ['refused', 'unresolved'],
  adapter_started: ['adapter_returned', 'adapter_threw'],
  adapter_returned: ['result_persisted', 'persistence_failed', 'failed_known', 'completed', 'unresolved'],
  adapter_threw: ['unresolved'],
  result_persisted: ['completed', 'projection_repaired'],
  persistence_failed: ['unresolved'],
  refused: [],
  replayed: [],
  claim_blocked: [],
  completed: [],
  failed_known: [],
  // The single reconciliation exit from a terminal state. Everything past it is
  // gated on an explicit authorized decision having already been recorded.
  unresolved: ['reconciliation_started'],
  reconciliation_started: ['reconciliation_completed', 'reconciliation_released', 'refused'],
  // A reconciled success is terminal only once the authoritative durable result
  // has been committed, exactly like an ordinary execution.
  reconciliation_completed: ['completed'],
  // "Confirmed not executed" reuses `failed_known`: authority was released and
  // no side effect occurred, which is precisely what that state already means,
  // and it is already excluded from `findExecutionRun` so a corrected retry is
  // not counted as a duplicate execution.
  reconciliation_released: ['failed_known'],
  projection_repaired: ['completed', 'refused'],
};

export function runStateForMissionRunEvent(type: RuntimeMissionRunEventType): RuntimeMissionRunState {
  return STATE_BY_EVENT[type];
}

export function isTerminalMissionRunEvent(type: RuntimeMissionRunEventType): boolean {
  return TERMINAL_EVENTS.has(type);
}

/**
 * Validates one ordered edge against the recorded history. Returns a stable
 * reason string when the edge is illegal, or `null` when it is allowed.
 */
export function checkMissionRunTransition(
  history: readonly RuntimeMissionRunEventType[],
  next: RuntimeMissionRunEventType
): string | null {
  if (history.length === 0) {
    return next === 'received' ? null : 'The first run transition must be "received".';
  }
  const previous = history[history.length - 1]!;
  if (!ALLOWED_EVENT_TRANSITIONS[previous].includes(next)) {
    return TERMINAL_EVENTS.has(previous)
      ? `Run transition "${previous}" is terminal and cannot be followed by "${next}".`
      : `Invalid mission run transition "${previous}" -> "${next}".`;
  }
  if (next === 'completed' && previous === 'adapter_returned' && history.includes('claim_acquired')) {
    return 'A claimed run cannot complete before its durable mission result is persisted.';
  }
  return null;
}
