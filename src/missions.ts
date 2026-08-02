/**
 * CHANTER Agent Runtime — mission execution layer (P1B).
 *
 * A mission is one externally requested product action (e.g. MCP asking
 * AutoPoster to schedule a post) driven through the existing task lifecycle:
 * the mission envelope carries identity/tenant/approval/idempotency context,
 * and `executeMission` maps it onto a real RuntimeTask so every existing
 * control — transition table, approval gate, action policy, redaction,
 * evidence bundle — applies unchanged.
 *
 * This module owns orchestration only. Product behavior lives in a
 * RuntimeMissionAdapter (see adapters/), and the adapter in turn delegates
 * to the product's own services; no business logic is duplicated here.
 *
 * Truthfulness guarantees:
 *  - the adapter is never invoked when validation, approval, or policy fails;
 *  - a downstream failure is never reported as success;
 *  - every result status is explicit (`succeeded`/`failed`/`denied`/
 *    `validation_failed`/`approval_required`/`duplicate`/`unavailable`);
 *  - all outputs, errors, and evidence pass through the runtime's redaction
 *    choke points before leaving this module.
 */
import { createHash } from 'node:crypto';
import type { JsonValue, RuntimeProduct, RuntimeRiskLevel, RuntimeExecutionPolicy } from './types.js';
import {
  approveTask,
  attachEvidence,
  attachPlan,
  completeTask,
  createTask,
  failTask,
  failValidation,
  passValidation,
  requireApproval,
  startExecution,
  startValidation,
  type RuntimeEvidenceInput,
} from './tasks.js';
import { evaluateRuntimeActionPolicy, type RuntimeActionDecision, type RuntimeActionType } from './policy.js';
import { createEvidenceBundle, type RuntimeEvidenceBundle } from './evidence.js';
import { redactJsonValue, redactText } from './redaction.js';
import {
  createMissionRunIdempotencyKeyHash,
  type RuntimeMissionRunClaimRef,
  type RuntimeMissionRunHandle,
  type RuntimeMissionRunLedger,
  type RuntimeMissionRunApprovalAuthorityRef,
  type RuntimeMissionRunScope,
  type RuntimeMissionRunTransition,
} from './missionRunLedger.js';
import {
  APPROVAL_AUTHORITY_STORE_CAPABILITY,
  APPROVAL_CLEAN_STATE_POLICY,
  ApprovalCheckpointAuthorityError,
  assertRuntimeApprovalObservationMatchesManifest,
  createApprovalAuthorityBindingHash,
  createRuntimeApprovalAuthorityEvidence,
  createRuntimeApprovalCheckpointManifest,
  inspectRuntimeApprovalRepository,
  isRuntimeApprovalObservationExpired,
  normalizeRuntimeApprovalEvidenceReferences,
  type RuntimeApprovalAuthorityEvidence,
  type RuntimeApprovalCheckpointManifest,
  type RuntimeApprovalCheckpointStore,
  type RuntimeApprovalEvidenceReference,
  type RuntimeApprovalObservation,
} from './approvalCheckpointAuthority.js';
import type { RuntimeApprovalTrustStore } from './approvalIssuerAuthenticity.js';
import { SystemTemporalClock, type TemporalClock } from './temporalAuthority.js';
import type { RealAIValueInput } from './realAIValueContract.js';
import {
  createMissionValueObservation,
  type MissionRealAIValueObservation,
} from './missionValueObservation.js';

// ---------------------------------------------------------------------------
// Mission request contract
// ---------------------------------------------------------------------------

/** Who is asking for this mission. */
export interface RuntimeMissionActor {
  /** Stable identifier for the requester, e.g. 'mcp-client', 'founder'. */
  id: string;
  kind?: 'human' | 'agent' | 'service';
}

/** Tenant/account scope the mission executes under. */
export interface RuntimeMissionTenant {
  /** Owning user/tenant identifier. Downstream products re-verify this server-side. */
  userId: string;
  /** Optional workspace scope. Downstream products re-verify membership server-side. */
  workspaceId?: string;
  /** Optional product account/channel scope (e.g. a TikTok channel id). */
  accountId?: string;
}

/** Approval context supplied by the caller. The runtime decides whether it is sufficient. */
export interface RuntimeMissionApproval {
  approved: boolean;
  approvedBy?: string;
  note?: string;
}

/** One externally requested product action. */
export interface RuntimeMissionRequest {
  /** Caller-supplied unique id for this mission. */
  missionId: string;
  /** Correlation id preserved through the full call chain. Defaults to missionId. */
  traceId?: string;
  product: RuntimeProduct;
  /** Canonical action id, e.g. 'autoposter.post.schedule'. */
  action: string;
  actor: RuntimeMissionActor;
  tenant: RuntimeMissionTenant;
  /** Action-specific payload. Validated by the adapter before any execution. */
  input: Record<string, JsonValue>;
  /** Optional free-form policy reason recorded with the policy decision. */
  policyContext?: { reason?: string };
  approval?: RuntimeMissionApproval;
  /** Required for write actions (spec.requiresIdempotencyKey). */
  idempotencyKey?: string;
  metadata?: Record<string, JsonValue>;
  /** ISO-8601 timestamp of when the caller issued the request. */
  requestedAt?: string;
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(',')}}`;
}

/**
 * Stable SHA-256 binding for the execution payload and exact tenant scope.
 * Object key order is normalized; opaque workspace/account identifiers are
 * deliberately preserved byte-for-byte.
 */
export function createRuntimeMissionPayloadHash(request: RuntimeMissionRequest): string {
  const payload: JsonValue = {
    version: 'runtime-mission-payload-v1',
    product: request.product,
    action: request.action,
    tenant: {
      userId: request.tenant.userId.trim(),
      workspaceId: request.tenant.workspaceId ?? null,
      accountId: request.tenant.accountId ?? null,
    },
    input: request.input,
  };
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

// ---------------------------------------------------------------------------
// Mission result contract
// ---------------------------------------------------------------------------

/** Explicit, truthful mission outcome statuses. */
export type RuntimeMissionStatus =
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'validation_failed'
  | 'approval_required'
  | 'duplicate'
  | 'unavailable';

/** One structured, redacted error. `code` is stable; `message` is human-readable. */
export interface RuntimeMissionError {
  code: string;
  message: string;
}

export interface RuntimeMissionApprovalDecision {
  required: boolean;
  approved: boolean;
  approvedBy: string | null;
  authority?: RuntimeMissionApprovalAuthorityRef;
}

export interface RuntimeMissionApprovalAuthorityRef {
  checkpointId: string;
  approvalRequestId: string;
  manifestHash: string;
  observationHash: string | null;
  bindingHash: string | null;
  evidenceHash: string;
  state: 'pending' | 'approved' | 'rejected' | 'refused';
}

export type RuntimeMissionIdempotencyOutcome =
  | 'not_applicable'
  | 'first_execution'
  | 'duplicate'
  | 'mismatch';

export interface RuntimeMissionIdempotencyResult {
  key: string | null;
  outcome: RuntimeMissionIdempotencyOutcome;
  /** Set when outcome is 'duplicate': the mission that originally executed this key. */
  originalMissionId?: string;
}

export interface RuntimeMissionResult {
  missionId: string;
  traceId: string;
  product: RuntimeProduct;
  action: string;
  status: RuntimeMissionStatus;
  output: JsonValue | null;
  evidence: RuntimeEvidenceBundle | null;
  warnings: string[];
  errors: RuntimeMissionError[];
  policyDecision: RuntimeActionDecision | null;
  approvalDecision: RuntimeMissionApprovalDecision;
  idempotency: RuntimeMissionIdempotencyResult;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  valueObservation?: MissionRealAIValueObservation | null;
}

// ---------------------------------------------------------------------------
// Mission adapter contract
// ---------------------------------------------------------------------------

/** Declares one action an adapter supports and how the runtime must gate it. */
export interface RuntimeMissionActionSpec {
  action: string;
  description: string;
  /** Maps to the action policy evaluator ('read' or 'write' today). */
  policyActionType: Extract<RuntimeActionType, 'read' | 'write'>;
  riskLevel: RuntimeRiskLevel;
  executionPolicy: RuntimeExecutionPolicy;
  /** True when a missing idempotency key must fail the mission closed. */
  requiresIdempotencyKey: boolean;
  /**
   * Optional product-owned validation for every identity field that affects
   * replay scope. It runs before stored or in-flight results can be reused, so
   * a malformed request cannot bypass adapter validation through a cache hit.
   */
  validateIdempotencyScope?: (request: RuntimeMissionRequest) => RuntimeMissionError[];
  /**
   * Optional product-owned canonical scope that participates in Runtime
   * idempotency. This prevents one logical provider/resource scope from
   * replaying another while keeping product normalization out of the core.
   */
  resolveIdempotencyScope?: (request: RuntimeMissionRequest) => string | null;
  /** Stable downstream operation identity persisted with replay evidence. */
  downstreamOperationType?: string;
  /** Product-owned exact provider identity; opaque bytes are preserved. */
  resolveReplayProvider?: (request: RuntimeMissionRequest) => string | null;
}

/**
 * What an adapter reports back after actually attempting the operation.
 * `ok: false` must carry a truthful `status` refinement and structured errors.
 */
export interface RuntimeMissionAdapterOutcome {
  ok: boolean;
  /** Refines the mission status for failures. Ignored when ok=true unless 'duplicate'. */
  status?: 'succeeded' | 'failed' | 'denied' | 'validation_failed' | 'unavailable' | 'duplicate';
  output?: JsonValue;
  warnings?: string[];
  errors?: RuntimeMissionError[];
  evidence?: RuntimeEvidenceInput[];
}

/** A product adapter that can execute mission actions (distinct from the mapping-only RuntimeProductAdapter). */
export interface RuntimeMissionAdapter {
  /** Stable identifier, e.g. 'autoposter-mission-adapter'. */
  id: string;
  product: RuntimeProduct;
  version: string;
  actions: RuntimeMissionActionSpec[];
  execute(request: RuntimeMissionRequest, spec: RuntimeMissionActionSpec): Promise<RuntimeMissionAdapterOutcome>;
}

// ---------------------------------------------------------------------------
// Adapter registry
// ---------------------------------------------------------------------------

/** Immutable lookup from product to its registered mission adapter. */
export interface RuntimeMissionAdapterRegistry {
  getAdapter(product: RuntimeProduct): RuntimeMissionAdapter | undefined;
  listAdapters(): RuntimeMissionAdapter[];
}

/** Builds a registry. Registering two adapters for one product is a wiring bug and throws. */
export function createMissionAdapterRegistry(adapters: RuntimeMissionAdapter[]): RuntimeMissionAdapterRegistry {
  const byProduct = new Map<RuntimeProduct, RuntimeMissionAdapter>();
  for (const adapter of adapters) {
    if (byProduct.has(adapter.product)) {
      throw new Error(`Duplicate mission adapter for product "${adapter.product}".`);
    }
    byProduct.set(adapter.product, adapter);
  }
  return {
    getAdapter: (product) => byProduct.get(product),
    listAdapters: () => [...byProduct.values()],
  };
}

// ---------------------------------------------------------------------------
// Idempotency store
// ---------------------------------------------------------------------------

/**
 * Records the result of every mission that actually reached an adapter. The
 * runtime supplies an opaque key scoped to product + action + tenant user +
 * workspace + exact account + product-owned canonical scope + caller
 * idempotency key, preventing one action or tenant/account/provider scope
 * from replaying another scope's result. Missions that never executed
 * (validation/approval/policy refusals) do not consume their key, so a
 * corrected retry with the same caller key still works.
 */
export interface RuntimeMissionReplayBinding {
  missionId: string;
  action: string;
  workspaceId: string | null;
  provider: string | null;
  accountId: string | null;
  idempotencyKey: string;
  payloadHash: string;
  downstreamOperationType: string;
  /** Content binding for persisted approval authority; null only for nonapproval execution. */
  approvalAuthorityBindingHash: string | null;
}

export interface RuntimeMissionIdempotencyRecord {
  binding: RuntimeMissionReplayBinding;
  result: RuntimeMissionResult;
}

/** Proof that this caller currently holds exclusive execution authority. */
export interface RuntimeMissionClaimTicket {
  missionId: string;
  /** Unique per acquisition, so a stale ticket can never release a newer claim. */
  claimId: string;
  acquiredAt: string;
}

/**
 * Result of attempting to acquire exclusive execution authority. Every variant
 * except `claimed` means the caller must not invoke the adapter.
 */
export type RuntimeMissionClaimOutcome =
  | { kind: 'claimed'; claim: RuntimeMissionClaimTicket }
  | { kind: 'already_completed'; record: RuntimeMissionIdempotencyRecord }
  | { kind: 'active_claim'; heldSince: string; ownerId: string | null }
  | { kind: 'binding_mismatch'; binding: RuntimeMissionReplayBinding }
  | { kind: 'unresolved_outcome'; reason: string }
  | { kind: 'corrupted_state'; reason: string };

/** Exact durable claim state. Reconciliation reads it; execution never does. */
export interface RuntimeMissionDurableClaimView {
  claimId: string;
  state: 'active' | 'unresolved';
  ownerId: string | null;
  acquiredAt: string;
  /** Why the claim became unresolved, when it did. */
  reason: string | null;
  binding: RuntimeMissionReplayBinding;
}

export interface RuntimeMissionDurableCompletedView {
  completedAt: string;
  binding: RuntimeMissionReplayBinding;
  result: RuntimeMissionResult;
}

/** Everything durable authority knows about one mission, in one read. */
export interface RuntimeMissionDurableStateView {
  missionId: string;
  completed: RuntimeMissionDurableCompletedView | null;
  claim: RuntimeMissionDurableClaimView | null;
}

/** The exact claim identity a reconciler observed, for compare-and-set. */
export interface RuntimeMissionClaimExpectation {
  missionId: string;
  claimId: string;
  state: 'active' | 'unresolved';
}

export type RuntimeMissionClaimCasOutcome =
  | { kind: 'applied' }
  /** Already retired. Idempotent success, not a conflict. */
  | { kind: 'already_absent' }
  | { kind: 'conflict'; reason: string };

export type RuntimeMissionResultCommitOutcome =
  | { kind: 'committed' }
  /** A completed record already existed. The caller must verify it is the same. */
  | { kind: 'already_present' };

export interface RuntimeMissionIdempotencyStore {
  /**
   * Fails closed by throwing when durable state exists but cannot be trusted
   * (corrupted bytes, unknown schema, failed integrity check). Returning
   * `undefined` must mean "no record", never "unreadable record".
   */
  getByMissionId(missionId: string): RuntimeMissionIdempotencyRecord | undefined;
  set(record: RuntimeMissionIdempotencyRecord): void;
  /**
   * Optional durable-claim seam. A store that implements `claimExecution` gets
   * cross-process mutual exclusion around the adapter; a store that omits it
   * (such as `createInMemoryIdempotencyStore`) keeps the original in-process
   * get-then-set behavior unchanged.
   */
  claimExecution?(binding: RuntimeMissionReplayBinding): RuntimeMissionClaimOutcome;
  /** Durably records the completed result and retires the claim. */
  completeExecution?(claim: RuntimeMissionClaimTicket, record: RuntimeMissionIdempotencyRecord): void;
  /** Releases a claim whose adapter is known to have produced no side effect. */
  releaseExecution?(claim: RuntimeMissionClaimTicket): RuntimeMissionClaimCasOutcome | void;
  /** Marks an uncertain outcome unresolved so later processes fail closed. */
  abandonExecution?(claim: RuntimeMissionClaimTicket, reason: string): void;

  // -- Reconciliation seam. Never used by executeMission. --------------------

  /**
   * Exact durable authority state, claim included. Fails closed by throwing
   * when state exists but cannot be trusted, exactly like `getByMissionId`.
   */
  inspectDurableState?(missionId: string): RuntimeMissionDurableStateView;
  /**
   * Persists an authoritative completed result *without* touching the claim,
   * so a reconciler can commit the result first and only then retire the exact
   * claim it observed. `set` cannot serve here: it retires whatever claim it
   * finds, which is not a compare-and-set.
   *
   * Publication is exclusive: an existing completed record is never replaced,
   * and `already_present` is reported instead. Reconciliation therefore cannot
   * overwrite a result the executing owner legitimately committed, and two
   * concurrent reconcilers cannot race each other's writes.
   */
  persistReconciledResult?(record: RuntimeMissionIdempotencyRecord): RuntimeMissionResultCommitOutcome;
  /**
   * Retires the exact expected claim. A claim whose identity or state changed
   * since it was observed is never retired, so a stale reconciliation decision
   * cannot retire newer state.
   */
  retireClaim?(expected: RuntimeMissionClaimExpectation): RuntimeMissionClaimCasOutcome;
}

function createReplayBinding(
  request: RuntimeMissionRequest,
  spec: RuntimeMissionActionSpec,
  callerKey: string,
  approvalAuthorityBindingHash: string | null = null
): RuntimeMissionReplayBinding {
  return {
    missionId: request.missionId,
    action: request.action,
    workspaceId: request.tenant.workspaceId ?? null,
    provider: spec.resolveReplayProvider?.(request)
      ?? (typeof request.input.provider === 'string' ? request.input.provider : null),
    accountId: request.tenant.accountId ?? null,
    idempotencyKey: callerKey,
    payloadHash: createRuntimeMissionPayloadHash(request),
    downstreamOperationType:
      spec.downstreamOperationType ?? `${request.product}:${request.action}`,
    approvalAuthorityBindingHash,
  };
}

function replayBindingsEqual(
  left: RuntimeMissionReplayBinding,
  right: RuntimeMissionReplayBinding
): boolean {
  return left.missionId === right.missionId
    && left.action === right.action
    && left.workspaceId === right.workspaceId
    && left.provider === right.provider
    && left.accountId === right.accountId
    && left.idempotencyKey === right.idempotencyKey
    && left.payloadHash === right.payloadHash
    && left.downstreamOperationType === right.downstreamOperationType
    && (left.approvalAuthorityBindingHash ?? null) === (right.approvalAuthorityBindingHash ?? null);
}

/**
 * Per-store in-flight executions close the async get-then-set window without
 * changing the public store interface. Only missions that clear validation,
 * approval, and policy gates are registered here.
 */
const inFlightByStore = new WeakMap<
  RuntimeMissionIdempotencyStore,
  Map<string, { binding: RuntimeMissionReplayBinding; result: Promise<RuntimeMissionResult> }>
>();

function inFlightExecutions(
  store: RuntimeMissionIdempotencyStore
): Map<string, { binding: RuntimeMissionReplayBinding; result: Promise<RuntimeMissionResult> }> {
  const existing = inFlightByStore.get(store);
  if (existing) return existing;
  const created = new Map<
    string,
    { binding: RuntimeMissionReplayBinding; result: Promise<RuntimeMissionResult> }
  >();
  inFlightByStore.set(store, created);
  return created;
}

/** Simple per-process Map-backed store. Durable stores can implement the same interface. */
export function createInMemoryIdempotencyStore(): RuntimeMissionIdempotencyStore {
  const records = new Map<string, RuntimeMissionIdempotencyRecord>();
  return {
    getByMissionId: (missionId) => records.get(missionId),
    set: (record) => {
      records.set(record.binding.missionId, record);
    },
  };
}

// ---------------------------------------------------------------------------
// executeMission
// ---------------------------------------------------------------------------

/** Exact persisted authority tuple supplied identically for checkpoint and resume calls. */
export interface RuntimeMissionApprovalAuthorityInput {
  operationId: string;
  stepId: string;
  checkpointId: string;
  approvalRequestId: string;
  approvalPolicyId: string;
  repositoryId: string;
  repositoryRoot: string;
  expectedHead: string;
  cleanStatePolicy: typeof APPROVAL_CLEAN_STATE_POLICY;
  evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
  /** Required on resume after the immutable checkpoint has been observed. */
  manifestHash?: string;
  /** Required on resume after the immutable approval observation has been observed. */
  observationHash?: string;
}

export interface ExecuteMissionOptions {
  registry: RuntimeMissionAdapterRegistry;
  idempotencyStore?: RuntimeMissionIdempotencyStore;
  /**
   * Optional durable Agent Run Ledger. It records what happened and never
   * authorizes anything: execution authority stays with the idempotency
   * claim. Omitting it leaves runtime behavior exactly as it was.
   */
  runLedger?: RuntimeMissionRunLedger;
  /** Required persisted checkpoint identity for every approval-required action. */
  approvalAuthority?: RuntimeMissionApprovalAuthorityInput;
  /**
   * Trusted approval issuers. Required for every approval-required action:
   * without it the Runtime cannot prove *who* issued an observation, so it
   * refuses rather than trusting whoever could write the state directory.
   */
  approvalTrustStore?: RuntimeApprovalTrustStore;
  /**
   * Instant source for the approval-expiry decision. Defaults to the system
   * clock; tests inject `FakeTemporalClock` so expiry proofs never depend on
   * wall-clock timing.
   */
  clock?: TemporalClock;
  failureInjector?: (
    boundary:
      | 'after_runtime_receives_queue_id_before_result_persistence'
      | 'after_runtime_result_persistence'
      | 'after_approval_checkpoint_persistence'
      | 'after_claim_acquisition_before_approval_guard'
      | 'after_approval_guard_refusal_evidence_before_claim_release',
    request: RuntimeMissionRequest,
    result?: RuntimeMissionResult
  ) => void;
  /**
   * Optional Real AI Value factor inputs. When provided, an observational
   * Real AI Value record is constructed and attached to the mission result.
   */
  valueFactors?: RealAIValueInput;
}

interface ResultDraft {
  status: RuntimeMissionStatus;
  output?: JsonValue | null;
  evidence?: RuntimeEvidenceBundle | null;
  warnings?: string[];
  errors?: RuntimeMissionError[];
  policyDecision?: RuntimeActionDecision | null;
  approvalDecision?: RuntimeMissionApprovalDecision;
  idempotency?: RuntimeMissionIdempotencyResult;
  valueObservation?: MissionRealAIValueObservation | null;
}

function redactErrors(errors: RuntimeMissionError[] | undefined): RuntimeMissionError[] {
  return (errors ?? []).map((error) => ({ code: error.code, message: redactText(error.message) }));
}

function validateRequestShape(request: RuntimeMissionRequest): RuntimeMissionError[] {
  const errors: RuntimeMissionError[] = [];
  if (!request.missionId || !request.missionId.trim()) {
    errors.push({ code: 'MISSING_MISSION_ID', message: 'missionId is required.' });
  }
  if (!request.action || !request.action.trim()) {
    errors.push({ code: 'MISSING_ACTION', message: 'action is required.' });
  }
  if (!request.actor || !request.actor.id || !request.actor.id.trim()) {
    errors.push({ code: 'MISSING_ACTOR', message: 'actor.id is required.' });
  }
  if (!request.tenant || !request.tenant.userId || !request.tenant.userId.trim()) {
    errors.push({ code: 'MISSING_TENANT', message: 'tenant.userId is required.' });
  }
  if (request.input === null || typeof request.input !== 'object' || Array.isArray(request.input)) {
    errors.push({ code: 'INVALID_INPUT', message: 'input must be an object payload.' });
  }
  if (request.requestedAt !== undefined && Number.isNaN(Date.parse(request.requestedAt))) {
    errors.push({ code: 'INVALID_REQUESTED_AT', message: 'requestedAt must be a valid ISO-8601 timestamp.' });
  }
  return errors;
}

type DurableApprovalMissionStore = RuntimeMissionIdempotencyStore & RuntimeApprovalCheckpointStore;

function asDurableApprovalStore(
  store: RuntimeMissionIdempotencyStore | undefined
): DurableApprovalMissionStore | null {
  if (!store || (store as Partial<RuntimeApprovalCheckpointStore>).approvalAuthorityCapability
    !== APPROVAL_AUTHORITY_STORE_CAPABILITY) return null;
  const candidate = store as Partial<RuntimeApprovalCheckpointStore>;
  return typeof candidate.getApprovalCheckpointManifest === 'function'
    && typeof candidate.persistApprovalCheckpointManifest === 'function'
    && typeof candidate.getApprovalObservation === 'function'
    && typeof candidate.persistApprovalObservation === 'function'
    && typeof candidate.getApprovalAuthorityEvidence === 'function'
    && typeof candidate.persistApprovalAuthorityEvidence === 'function'
    ? store as DurableApprovalMissionStore
    : null;
}

function runtimeApprovalError(error: unknown, fallbackCode: string): RuntimeMissionError {
  if (error instanceof ApprovalCheckpointAuthorityError) {
    return { code: `RUNTIME_${error.code}`, message: error.message };
  }
  return {
    code: fallbackCode,
    message: error instanceof Error ? error.message : 'Persisted approval authority could not be validated.',
  };
}

function approvalEvidenceCodeForError(error: unknown): RuntimeApprovalAuthorityEvidence['code'] {
  if (!(error instanceof ApprovalCheckpointAuthorityError)) return 'APPROVAL_AUTHORITY_BINDING_MISMATCH';
  switch (error.code) {
    case 'APPROVAL_MANIFEST_HASH_MISMATCH':
    case 'APPROVAL_OBSERVATION_HASH_MISMATCH':
    case 'APPROVAL_AUTHORITY_BINDING_MISMATCH':
    case 'APPROVAL_UNSUPPORTED_SCHEMA':
    case 'APPROVAL_REQUEST_MISMATCH':
    case 'APPROVAL_MISSION_MISMATCH':
    case 'APPROVAL_OPERATION_STEP_MISMATCH':
    case 'APPROVAL_CHECKPOINT_MISMATCH':
    case 'APPROVAL_REPOSITORY_MISMATCH':
    case 'APPROVAL_POLICY_MISMATCH':
    case 'APPROVAL_EXPECTED_HEAD_MISMATCH':
    case 'APPROVAL_REPOSITORY_HEAD_UNAVAILABLE':
    case 'APPROVAL_REPOSITORY_ID_UNAVAILABLE':
    case 'APPROVAL_REPOSITORY_STATE_UNAVAILABLE':
      return error.code;
    default:
      return 'APPROVAL_AUTHORITY_BINDING_MISMATCH';
  }
}

function approvalAuthorityInputMatchesManifest(
  input: RuntimeMissionApprovalAuthorityInput,
  manifest: RuntimeApprovalCheckpointManifest,
  request: RuntimeMissionRequest,
  operationType: string,
  idempotencyKey: string,
  payloadHash: string
): RuntimeMissionError | null {
  const mismatch = (
    code: string,
    message: string
  ): RuntimeMissionError => ({ code, message });
  if (manifest.missionId !== request.missionId) {
    return mismatch('RUNTIME_APPROVAL_MISSION_MISMATCH', 'Persisted approval mission identity does not match.');
  }
  if (manifest.operationId !== input.operationId || manifest.operationId !== operationType) {
    return mismatch('RUNTIME_APPROVAL_OPERATION_MISMATCH', 'Persisted approval operation identity does not match.');
  }
  if (manifest.action !== request.action || manifest.stepId !== input.stepId) {
    return mismatch('RUNTIME_APPROVAL_STEP_MISMATCH', 'Persisted approval action or step identity does not match.');
  }
  if (manifest.checkpointId !== input.checkpointId) {
    return mismatch('RUNTIME_APPROVAL_CHECKPOINT_MISMATCH', 'Persisted approval checkpoint identity does not match.');
  }
  if (manifest.approvalRequestId !== input.approvalRequestId) {
    return mismatch('RUNTIME_APPROVAL_REQUEST_MISMATCH', 'Persisted approval request identity does not match.');
  }
  if (
    manifest.repositoryId !== input.repositoryId
    || manifest.repositoryRoot !== input.repositoryRoot
  ) {
    return mismatch('RUNTIME_APPROVAL_REPOSITORY_MISMATCH', 'Persisted approval repository identity does not match.');
  }
  if (manifest.expectedHead !== input.expectedHead) {
    return mismatch('RUNTIME_APPROVAL_EXPECTED_HEAD_MISMATCH', 'Persisted approval expected HEAD does not match.');
  }
  if (
    manifest.cleanStatePolicy !== input.cleanStatePolicy
    || manifest.approvalPolicyId !== input.approvalPolicyId
  ) {
    return mismatch('RUNTIME_APPROVAL_POLICY_MISMATCH', 'Persisted approval policy binding does not match.');
  }
  let inputEvidenceReferences: readonly RuntimeApprovalEvidenceReference[];
  try {
    inputEvidenceReferences = normalizeRuntimeApprovalEvidenceReferences(input.evidenceReferences);
  } catch (error) {
    return runtimeApprovalError(error, 'RUNTIME_APPROVAL_EVIDENCE_REFERENCE_MISMATCH');
  }
  if (
    inputEvidenceReferences.length !== manifest.evidenceReferences.length
    || inputEvidenceReferences.some((reference, index) => {
      const persisted = manifest.evidenceReferences[index];
      return persisted === undefined
        || reference.evidenceId !== persisted.evidenceId
        || reference.kind !== persisted.kind
        || reference.sha256 !== persisted.sha256;
    })
  ) {
    return mismatch(
      'RUNTIME_APPROVAL_EVIDENCE_REFERENCE_MISMATCH',
      'Persisted approval evidence references do not match.'
    );
  }
  if (manifest.idempotencyKey !== idempotencyKey) {
    return mismatch('RUNTIME_IDEMPOTENCY_MISMATCH', 'Persisted approval idempotency key does not match.');
  }
  if (manifest.payloadHash !== payloadHash) {
    return mismatch('RUNTIME_PAYLOAD_MISMATCH', 'Persisted approval payload hash does not match.');
  }
  return null;
}

function authorityEvidenceFor(input: {
  event: RuntimeApprovalAuthorityEvidence['event'];
  code: RuntimeApprovalAuthorityEvidence['code'];
  manifest: RuntimeApprovalCheckpointManifest;
  observation: RuntimeApprovalObservation | null;
  bindingHash: string | null;
  observedHead: string | null;
  trackedDirty: boolean | null;
  untrackedDirty: boolean | null;
}): RuntimeApprovalAuthorityEvidence {
  return createRuntimeApprovalAuthorityEvidence({
    event: input.event,
    code: input.code,
    missionId: input.manifest.missionId,
    operationId: input.manifest.operationId,
    action: input.manifest.action,
    stepId: input.manifest.stepId,
    checkpointId: input.manifest.checkpointId,
    approvalRequestId: input.manifest.approvalRequestId,
    repositoryId: input.manifest.repositoryId,
    expectedHead: input.manifest.expectedHead,
    observedHead: input.observedHead,
    trackedDirty: input.trackedDirty,
    untrackedDirty: input.untrackedDirty,
    manifestHash: input.manifest.manifestHash,
    observationHash: input.observation?.observationHash ?? null,
    approvalAuthorityBindingHash: input.bindingHash,
    evidenceReferences: input.observation?.evidenceReferences ?? input.manifest.evidenceReferences,
  });
}

function missionApprovalAuthorityRef(
  manifest: RuntimeApprovalCheckpointManifest,
  observation: RuntimeApprovalObservation | null,
  bindingHash: string | null,
  evidenceHash: string,
  state: RuntimeMissionApprovalAuthorityRef['state']
): RuntimeMissionApprovalAuthorityRef {
  return {
    checkpointId: manifest.checkpointId,
    approvalRequestId: manifest.approvalRequestId,
    manifestHash: manifest.manifestHash,
    observationHash: observation?.observationHash ?? null,
    bindingHash,
    evidenceHash,
    state,
  };
}

/**
 * Executes one mission through the full runtime control chain:
 *
 *   validate envelope -> resolve adapter/action -> idempotency replay check
 *   -> RuntimeTask creation (redacted inputs) -> approval gate -> action
 *   policy gate -> adapter execution -> validation -> truthful result
 *   + redacted evidence bundle.
 *
 * Never throws for mission-level failures — every refusal and downstream
 * failure is returned as a structured, truthful RuntimeMissionResult.
 */
export async function executeMission(
  request: RuntimeMissionRequest,
  options: ExecuteMissionOptions
): Promise<RuntimeMissionResult> {
  const clock = options.clock ?? new SystemTemporalClock();
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const traceId = request.traceId && request.traceId.trim() ? request.traceId : request.missionId;

  const approvalDecisionDefault: RuntimeMissionApprovalDecision = {
    required: false,
    approved: Boolean(request.approval?.approved),
    approvedBy: request.approval?.approvedBy?.trim() || null,
  };

  /**
   * Ledger write failures that must not fail the mission closed still have to
   * be visible, so they are surfaced on every result `finish` produces.
   */
  const ledgerWarnings: string[] = [];

  const finish = (draft: ResultDraft): RuntimeMissionResult => {
    const completedAt = new Date().toISOString();
    return {
      missionId: request.missionId,
      traceId,
      product: request.product,
      action: request.action,
      status: draft.status,
      output: draft.output === undefined ? null : redactJsonValue(draft.output as JsonValue),
      evidence: draft.evidence ?? null,
      warnings: [...(draft.warnings ?? []), ...ledgerWarnings].map(redactText),
      errors: redactErrors(draft.errors),
      policyDecision: draft.policyDecision ?? null,
      approvalDecision: draft.approvalDecision ?? approvalDecisionDefault,
      idempotency: draft.idempotency ?? {
        key: typeof request.idempotencyKey === 'string' && request.idempotencyKey.length > 0
          ? request.idempotencyKey
          : null,
        outcome: 'not_applicable',
      },
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.now() - startedMs),
      valueObservation:
        draft.valueObservation !== undefined
          ? draft.valueObservation
          : options.valueFactors
            ? createMissionValueObservation({
                missionId: request.missionId,
                traceId,
                product: request.product,
                action: request.action,
                factors: options.valueFactors,
              })
            : null,
    };
  };

  // 1. Envelope validation — fail closed before touching anything else.
  const shapeErrors = validateRequestShape(request);
  if (shapeErrors.length > 0) {
    return finish({ status: 'validation_failed', errors: shapeErrors });
  }

  // 1b. Agent run ledger — the run opens here, the first point at which the
  // envelope is guaranteed to carry a usable mission identity. A request that
  // fails shape validation has no identity to record a run under, and by
  // definition executed nothing.
  let run: RuntimeMissionRunHandle | null = null;
  const recordLedger = (transition: RuntimeMissionRunTransition): boolean => {
    const handle = run;
    if (!handle) return true;
    try {
      handle.record(transition);
      return true;
    } catch (error) {
      ledgerWarnings.push(
        `The agent run ledger could not record "${transition.type}" for run ${handle.runId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return false;
    }
  };
  /** The run that actually executed this mission, for truthful replay evidence. */
  const executionRunId = (): string | null => {
    if (!options.runLedger) return null;
    try {
      return options.runLedger.findExecutionRun(request.missionId)?.runId ?? null;
    } catch (error) {
      ledgerWarnings.push(
        `The agent run ledger could not resolve the original execution run: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return null;
    }
  };
  if (options.runLedger) {
    const runScope: RuntimeMissionRunScope = {
      product: request.product,
      action: request.action,
      traceId,
      actorId: request.actor.id,
      tenantUserId: request.tenant.userId,
      workspaceId: request.tenant.workspaceId ?? null,
      accountId: request.tenant.accountId ?? null,
      provider: typeof request.input.provider === 'string' ? request.input.provider : null,
    };
    try {
      run = options.runLedger.beginRun({ missionId: request.missionId, scope: runScope });
    } catch (error) {
      // Fail closed. Continuing would let a side effect happen that could never
      // be attributed to a run, which is exactly the unauditable case this
      // slice exists to prevent. Nothing has been claimed or executed yet.
      return finish({
        status: 'failed',
        errors: [{
          code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE',
          message: `The agent run ledger could not open a run for this mission, so it was not executed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        }],
      });
    }
  }

  // A durable store throws when state exists but cannot be trusted. That must
  // fail the mission closed as a truthful result, never execute the adapter
  // and never escape this function as an exception.
  const readStoredRecord = (
    missionId: string
  ): { ok: true; record: RuntimeMissionIdempotencyRecord | undefined } | { ok: false; error: RuntimeMissionError } => {
    try {
      return { ok: true, record: options.idempotencyStore?.getByMissionId(missionId) };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_DURABLE_STATE_UNREADABLE',
          message: `Durable mission state exists but could not be validated: ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      };
    }
  };
  /**
   * Every refusal that happens before execution authority is taken. It is
   * recorded as `refused`, which by construction can never be mistaken for an
   * acquired claim, and a failure to record it cannot make anything execute.
   */
  const refuse = (draft: ResultDraft): RuntimeMissionResult => {
    const reason = draft.errors?.[0];
    recordLedger({
      type: 'refused',
      detail: reason ? { code: reason.code, message: reason.message } : null,
    });
    return finish(draft);
  };
  const failClosedOnState = (error: RuntimeMissionError): RuntimeMissionResult => refuse({
    status: 'failed',
    errors: [error],
    idempotency: {
      key: typeof request.idempotencyKey === 'string' && request.idempotencyKey.length > 0
        ? request.idempotencyKey
        : null,
      outcome: 'mismatch',
    },
  });

  const storedMissionRead = readStoredRecord(request.missionId);
  if (!storedMissionRead.ok) return failClosedOnState(storedMissionRead.error);
  const storedMissionRecord = storedMissionRead.record;
  if (storedMissionRecord) {
    const requestedKey = typeof request.idempotencyKey === 'string' ? request.idempotencyKey : '';
    const requestedProvider = typeof request.input.provider === 'string'
      ? request.input.provider
      : storedMissionRecord.binding.provider;
    const scopeChanged = storedMissionRecord.binding.action !== request.action
      || storedMissionRecord.binding.workspaceId !== (request.tenant.workspaceId ?? null)
      || storedMissionRecord.binding.accountId !== (request.tenant.accountId ?? null)
      || storedMissionRecord.binding.provider !== requestedProvider;
    const code = storedMissionRecord.binding.idempotencyKey !== requestedKey
      ? 'RUNTIME_IDEMPOTENCY_MISMATCH'
      : scopeChanged
        ? 'RUNTIME_REPLAY_SCOPE_MISMATCH'
        : storedMissionRecord.binding.payloadHash !== createRuntimeMissionPayloadHash(request)
          ? 'RUNTIME_PAYLOAD_MISMATCH'
          : null;
    if (code) {
      return refuse({
        status: 'validation_failed',
        output: null,
        evidence: null,
        errors: [{
          code,
          message: code === 'RUNTIME_IDEMPOTENCY_MISMATCH'
            ? 'The mission is already bound to a different exact idempotency key.'
            : code === 'RUNTIME_PAYLOAD_MISMATCH'
              ? 'The mission is already bound to a different exact payload hash.'
              : 'The mission replay tuple does not match its authoritative stored binding.',
        }],
        idempotency: {
          key: requestedKey || null,
          outcome: 'mismatch',
          originalMissionId: storedMissionRecord.binding.missionId,
        },
      });
    }
  }

  // 2. Adapter + action resolution — unknown products/actions fail clearly.
  const adapter = options.registry.getAdapter(request.product);
  if (!adapter) {
    return refuse({
      status: 'denied',
      errors: [
        {
          code: 'UNKNOWN_PRODUCT',
          message: `No mission adapter is registered for product "${request.product}".`,
        },
      ],
    });
  }
  const spec = adapter.actions.find((candidate) => candidate.action === request.action);
  if (!spec) {
    return refuse({
      status: 'denied',
      errors: [
        {
          code: 'UNSUPPORTED_ACTION',
          message: `Action "${request.action}" is not supported by adapter "${adapter.id}". Supported: ${adapter.actions
            .map((candidate) => candidate.action)
            .join(', ')}.`,
        },
      ],
    });
  }

  // 3. Idempotency key requirement — fail closed when a write demands one.
  const idempotencyKey =
    typeof request.idempotencyKey === 'string' && request.idempotencyKey.length > 0
      ? request.idempotencyKey
      : null;
  if (spec.requiresIdempotencyKey && !idempotencyKey) {
    return refuse({
      status: 'validation_failed',
      errors: [
        {
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: `Action "${spec.action}" requires an idempotencyKey.`,
        },
      ],
    });
  }

  // 4. Idempotency replay — a key that already executed returns the stored
  //    result as an explicit duplicate instead of executing twice.
  // Product-owned replay scope must be valid before either the durable cache
  // or the in-flight coalescing map is consulted. In particular, a malformed
  // account/provider/workspace request must never inherit a prior success.
  const idempotencyScopeErrors = spec.validateIdempotencyScope?.(request) ?? [];
  if (idempotencyScopeErrors.length > 0) {
    return refuse({ status: 'validation_failed', errors: idempotencyScopeErrors });
  }

  const store = options.idempotencyStore;
  let replayBinding = idempotencyKey
    ? createReplayBinding(request, spec, idempotencyKey)
    : null;
  const replayMismatch = (
    existing: RuntimeMissionIdempotencyRecord | { binding: RuntimeMissionReplayBinding }
  ): RuntimeMissionResult => {
    const code = existing.binding.idempotencyKey !== replayBinding?.idempotencyKey
      ? 'RUNTIME_IDEMPOTENCY_MISMATCH'
      : existing.binding.payloadHash !== replayBinding?.payloadHash
        ? 'RUNTIME_PAYLOAD_MISMATCH'
        : 'RUNTIME_REPLAY_SCOPE_MISMATCH';
    return refuse({
      status: 'validation_failed',
      output: null,
      evidence: null,
      errors: [{
        code,
        message: code === 'RUNTIME_IDEMPOTENCY_MISMATCH'
          ? 'The mission is already bound to a different exact idempotency key.'
          : code === 'RUNTIME_PAYLOAD_MISMATCH'
            ? 'The mission is already bound to a different exact payload hash.'
            : 'The mission replay tuple does not match its authoritative stored binding.',
      }],
      idempotency: {
        key: idempotencyKey,
        outcome: 'mismatch',
        originalMissionId: existing.binding.missionId,
      },
    });
  };
  const replayExisting = (
    existing: RuntimeMissionResult,
    source: 'stored' | 'concurrent'
  ): RuntimeMissionResult => {
    const accepted = existing.status === 'succeeded' || existing.status === 'duplicate';
    const replayMessage = source === 'concurrent'
      ? `Idempotency key is already executing in mission ${existing.missionId}; this request shared its result and performed no second execution.`
      : `Idempotency key was already executed by mission ${existing.missionId} (status: ${existing.status}); no second execution was performed.`;
    // A replay is a real run, but never an execution run: it points at the run
    // that actually performed the side effect instead of repeating it.
    recordLedger({
      type: 'replayed',
      replayedFromRunId: executionRunId(),
      detail: { code: 'RUNTIME_MISSION_REPLAYED', message: replayMessage },
    });
    return finish({
      // A coalesced failure remains a failure. It is never converted into a
      // non-error duplicate, and no automatic retry is attempted.
      status: accepted ? 'duplicate' : existing.status,
      output: existing.output,
      evidence: existing.evidence,
      warnings: [...existing.warnings, replayMessage],
      errors: existing.errors,
      policyDecision: existing.policyDecision,
      approvalDecision: existing.approvalDecision,
      idempotency: { key: idempotencyKey, outcome: 'duplicate', originalMissionId: existing.missionId },
      valueObservation: existing.valueObservation,
    });
  };
  if (
    spec.requiresIdempotencyKey
    && idempotencyKey
    && idempotencyKey !== idempotencyKey.trim()
  ) {
    return refuse({
      status: 'validation_failed',
      errors: [{
        code: 'IDEMPOTENCY_KEY_NON_CANONICAL',
        message: 'idempotencyKey must contain no surrounding whitespace.',
      }],
      idempotency: { key: idempotencyKey, outcome: 'mismatch' },
    });
  }

  // 5. Real RuntimeTask — every existing lifecycle control now applies.
  let task = createTask({
    product: request.product,
    objective: `${spec.action} (mission ${request.missionId})`,
    riskLevel: spec.riskLevel,
    executionPolicy: spec.executionPolicy,
    inputs: {
      missionId: request.missionId,
      traceId,
      action: spec.action,
      actorId: request.actor.id,
      actorKind: request.actor.kind ?? 'agent',
      tenantUserId: request.tenant.userId,
      tenantWorkspaceId: request.tenant.workspaceId ?? null,
      tenantAccountId: request.tenant.accountId ?? null,
      input: request.input,
      metadata: request.metadata ?? {},
      requestedAt: request.requestedAt ?? startedAt,
    },
  });
  task = attachPlan(task, {
    summary: `Execute ${spec.action} through adapter ${adapter.id} v${adapter.version}.`,
    steps: [
      { description: 'Enforce approval and action policy gates' },
      { description: `Dispatch to ${adapter.id}` },
      { description: 'Validate the downstream outcome truthfully' },
    ],
  });

  // 6. Approval gate — reuses the transition table's enforcement.
  let approvalDecision: RuntimeMissionApprovalDecision = {
    required: task.approvalRequired,
    approved: task.approvalRequired ? false : approvalDecisionDefault.approved,
    approvedBy: task.approvalRequired ? null : approvalDecisionDefault.approvedBy,
  };
  let approvalManifest: RuntimeApprovalCheckpointManifest | null = null;
  let approvalObservation: RuntimeApprovalObservation | null = null;
  let approvalAuthorityBindingHash: string | null = null;
  if (task.approvalRequired) {
    task = requireApproval(task);
    const approvalStore = asDurableApprovalStore(store);
    if (!options.approvalAuthority) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_PERSISTED_AUTHORITY_REQUIRED',
          message: 'A transient approval cannot authorize an approval-required mission; persisted checkpoint authority is required.',
        }],
        approvalDecision,
      });
    }
    if (!approvalStore) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_DURABLE_STORE_REQUIRED',
          message: 'Approval-required execution needs the durable approval checkpoint store.',
        }],
        approvalDecision,
      });
    }
    if (!store?.claimExecution || !store.retireClaim) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_CLAIM_STORE_REQUIRED',
          message: 'Approval-required execution needs real durable claim and exact claim-retirement support.',
        }],
        approvalDecision,
      });
    }
    if (!options.runLedger) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_RUN_LEDGER_REQUIRED',
          message: 'Approval-required execution needs a durable run ledger for pre-adapter authority evidence.',
        }],
        approvalDecision,
      });
    }
    if (!options.approvalTrustStore) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_AUTHENTICITY_CONFIGURATION_UNAVAILABLE',
          message: 'Approval-required execution needs a trusted approval issuer configuration; write access to the state directory is not authority.',
        }],
        approvalDecision,
      });
    }
    if (!idempotencyKey || !replayBinding) {
      return refuse({
        status: 'validation_failed',
        evidence: createEvidenceBundle(task),
        errors: [{ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Approval-required execution needs an idempotency key.' }],
        approvalDecision,
      });
    }
    if (storedMissionRecord && (storedMissionRecord.binding.approvalAuthorityBindingHash ?? null) === null) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_PERSISTED_AUTHORITY_REQUIRED',
          message: 'The completed approval-required mission has no persisted approval authority binding and cannot replay.',
        }],
        approvalDecision,
      });
    }

    const authority = options.approvalAuthority;
    const operationType = spec.downstreamOperationType ?? `${request.product}:${request.action}`;
    if (authority.operationId !== operationType) {
      return refuse({
        status: 'validation_failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_APPROVAL_OPERATION_MISMATCH',
          message: 'Approval operation identity must equal the adapter downstream operation type.',
        }],
        approvalDecision,
      });
    }

    try {
      approvalManifest = approvalStore.getApprovalCheckpointManifest(request.missionId) ?? null;
      if (!approvalManifest) {
        if (authority.manifestHash !== undefined || authority.observationHash !== undefined) {
          return refuse({
            status: 'validation_failed',
            evidence: createEvidenceBundle(task),
            approvalDecision,
            errors: [{
              code: 'RUNTIME_APPROVAL_CHECKPOINT_MISSING',
              message: 'Resume authority named persisted hashes, but this mission has no approval checkpoint.',
            }],
          });
        }
        const inspection = inspectRuntimeApprovalRepository(authority.repositoryRoot);
        if (inspection.repositoryId !== authority.repositoryId) {
          return refuse({
            status: 'validation_failed', evidence: createEvidenceBundle(task), approvalDecision,
            errors: [{ code: 'RUNTIME_APPROVAL_REPOSITORY_MISMATCH', message: 'Checkpoint repository identity does not match the inspected checkout.' }],
          });
        }
        if (inspection.head !== authority.expectedHead) {
          return refuse({
            status: 'validation_failed', evidence: createEvidenceBundle(task), approvalDecision,
            errors: [{ code: 'RUNTIME_APPROVAL_EXPECTED_HEAD_MISMATCH', message: 'Checkpoint expected HEAD does not match the inspected committed HEAD.' }],
          });
        }
        if (inspection.trackedDirty) {
          return refuse({
            status: 'validation_failed', evidence: createEvidenceBundle(task), approvalDecision,
            errors: [{ code: 'RUNTIME_REPOSITORY_TRACKED_DIRTY', message: 'Tracked repository state is not clean.' }],
          });
        }
        if (inspection.untrackedDirty) {
          return refuse({
            status: 'validation_failed', evidence: createEvidenceBundle(task), approvalDecision,
            errors: [{ code: 'RUNTIME_REPOSITORY_UNTRACKED_DIRTY', message: 'Untracked repository state conflicts with the strict clean-state policy.' }],
          });
        }
        const created = createRuntimeApprovalCheckpointManifest({
          missionId: request.missionId,
          operationId: authority.operationId,
          action: request.action,
          stepId: authority.stepId,
          checkpointId: authority.checkpointId,
          repositoryId: authority.repositoryId,
          repositoryRoot: authority.repositoryRoot,
          expectedHead: authority.expectedHead,
          cleanStatePolicy: authority.cleanStatePolicy,
          approvalRequestId: authority.approvalRequestId,
          approvalPolicyId: authority.approvalPolicyId,
          idempotencyKey,
          payloadHash: replayBinding.payloadHash,
          evidenceReferences: authority.evidenceReferences,
          createdAt: startedAt,
        });
        const published = approvalStore.persistApprovalCheckpointManifest(created);
        if (published.status === 'conflict') {
          // Another process may have published the same semantic checkpoint
          // with its own creation instant. Re-read the immutable winner and let
          // the complete tuple comparison below distinguish replay from a true
          // authority conflict.
          approvalManifest = approvalStore.getApprovalCheckpointManifest(request.missionId) ?? null;
          if (!approvalManifest) {
            return refuse({
              status: 'validation_failed', evidence: createEvidenceBundle(task), approvalDecision,
              errors: [{ code: 'RUNTIME_APPROVAL_CHECKPOINT_CONFLICT', message: 'The immutable approval checkpoint winner could not be reconstructed.' }],
            });
          }
        } else {
          approvalManifest = published.value;
        }
      }

      const inputMismatch = approvalAuthorityInputMatchesManifest(
        authority,
        approvalManifest,
        request,
        operationType,
        idempotencyKey,
        replayBinding.payloadHash
      );
      if (inputMismatch) {
        return refuse({ status: 'validation_failed', evidence: createEvidenceBundle(task), errors: [inputMismatch], approvalDecision });
      }

      const checkpointEvidence = authorityEvidenceFor({
        event: 'checkpoint_persisted',
        code: 'APPROVAL_CHECKPOINT_PERSISTED',
        manifest: approvalManifest,
        observation: null,
        bindingHash: null,
        observedHead: null,
        trackedDirty: null,
        untrackedDirty: null,
      });
      const checkpointEvidencePublication = approvalStore.persistApprovalAuthorityEvidence(checkpointEvidence);
      if (checkpointEvidencePublication.status === 'conflict') {
        return refuse({
          status: 'failed', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{ code: 'RUNTIME_APPROVAL_EVIDENCE_CONFLICT', message: 'Checkpoint authority evidence conflicts with persisted state.' }],
        });
      }

      approvalObservation = approvalStore.getApprovalObservation(request.missionId) ?? null;
      if (!approvalObservation) {
        const authorityRef = missionApprovalAuthorityRef(
          approvalManifest, null, null, checkpointEvidence.evidenceHash, 'pending'
        );
        approvalDecision = { required: true, approved: false, approvedBy: null, authority: authorityRef };
        if (!recordLedger({
          type: 'approval_pending',
          approvalAuthority: {
            ...authorityRef,
            repositoryId: approvalManifest.repositoryId,
            expectedHead: approvalManifest.expectedHead,
            refusalSignature: null,
          },
        })) {
          return finish({
            status: 'failed', evidence: createEvidenceBundle(task), approvalDecision,
            errors: [{ code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE', message: 'The approval-pending transition could not be recorded.' }],
          });
        }
        options.failureInjector?.('after_approval_checkpoint_persistence', request);
        return finish({
          status: 'approval_required',
          evidence: createEvidenceBundle(task),
          errors: [{ code: 'RUNTIME_APPROVAL_OBSERVATION_MISSING', message: 'The immutable checkpoint is pending a bound approval observation.' }],
          approvalDecision,
        });
      }

      assertRuntimeApprovalObservationMatchesManifest(approvalManifest, approvalObservation);
      if (
        authority.manifestHash !== approvalManifest.manifestHash
        || authority.observationHash !== approvalObservation.observationHash
      ) {
        return refuse({
          status: 'validation_failed', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{
            code: 'RUNTIME_APPROVAL_AUTHORITY_BINDING_MISMATCH',
            message: 'Resume must name the exact persisted manifest and approval observation hashes.',
          }],
        });
      }
      approvalAuthorityBindingHash = createApprovalAuthorityBindingHash(approvalManifest, approvalObservation);
      replayBinding = createReplayBinding(request, spec, idempotencyKey, approvalAuthorityBindingHash);
      const observationEvidence = authorityEvidenceFor({
        event: 'approval_observed',
        code: 'APPROVAL_OBSERVATION_PERSISTED',
        manifest: approvalManifest,
        observation: approvalObservation,
        bindingHash: approvalAuthorityBindingHash,
        observedHead: null,
        trackedDirty: null,
        untrackedDirty: null,
      });
      const observationEvidencePublication = approvalStore.persistApprovalAuthorityEvidence(observationEvidence);
      if (observationEvidencePublication.status === 'conflict') {
        return refuse({
          status: 'failed', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{ code: 'RUNTIME_APPROVAL_EVIDENCE_CONFLICT', message: 'Approval observation evidence conflicts with persisted state.' }],
        });
      }
      const observedState: RuntimeMissionApprovalAuthorityRef['state'] = approvalObservation.status === 'approved'
        ? 'approved'
        : 'rejected';
      const observedAuthorityRef = missionApprovalAuthorityRef(
        approvalManifest,
        approvalObservation,
        approvalAuthorityBindingHash,
        observationEvidence.evidenceHash,
        observedState
      );
      approvalDecision = {
        required: true,
        approved: approvalObservation.status === 'approved',
        approvedBy: approvalObservation.approverId,
        authority: observedAuthorityRef,
      };
      if (!recordLedger({
        type: 'approval_resume_requested',
        approvalAuthority: {
          ...observedAuthorityRef,
          repositoryId: approvalManifest.repositoryId,
          expectedHead: approvalManifest.expectedHead,
          refusalSignature: null,
        },
      })) {
        return refuse({
          status: 'failed', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{ code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE', message: 'The approval resume request could not be recorded.' }],
        });
      }
      if (approvalObservation.status === 'rejected') {
        return refuse({
          status: 'denied', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{ code: 'RUNTIME_APPROVAL_REJECTED', message: 'The persisted approval observation rejected this checkpoint.' }],
        });
      }
      // Refuse an unauthentic approval before any claim is taken. Same decision
      // function as the pre-adapter guard, not a second rule: the guard below
      // stays the authoritative execution-time check.
      const preClaimAuthenticity = options.approvalTrustStore.verifyApprovalObservationAuthenticity(
        approvalObservation,
      );
      if (!preClaimAuthenticity.ok) {
        approvalDecision = {
          ...approvalDecision,
          approved: false,
          approvedBy: null,
          authority: { ...observedAuthorityRef, state: 'refused' },
        };
        return refuse({
          status: 'denied', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{
            code: `RUNTIME_${preClaimAuthenticity.code}`,
            message: preClaimAuthenticity.message,
          }],
        });
      }
      // Refuse an already-expired approval before any claim is taken. This is
      // the same decision function the pre-adapter guard uses, not a second
      // rule: the guard below remains the authoritative execution-time check.
      if (isRuntimeApprovalObservationExpired(approvalObservation, clock.nowInstant().getTime())) {
        // An expired approval is never reported as approved, even though the
        // persisted observation's own status is `approved`.
        approvalDecision = {
          ...approvalDecision,
          approved: false,
          approvedBy: null,
          authority: { ...observedAuthorityRef, state: 'refused' },
        };
        return refuse({
          status: 'denied', evidence: createEvidenceBundle(task), approvalDecision,
          errors: [{ code: 'RUNTIME_APPROVAL_EXPIRED', message: 'The persisted approval observation expired before this resume.' }],
        });
      }
      task = approveTask(task, approvalObservation.approverId!, approvalObservation.note ?? undefined);
    } catch (error) {
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [runtimeApprovalError(error, 'RUNTIME_APPROVAL_AUTHORITY_UNREADABLE')],
        approvalDecision,
      });
    }
  }

  if (replayBinding && store) {
    const existingRead = readStoredRecord(replayBinding.missionId);
    if (!existingRead.ok) return failClosedOnState(existingRead.error);
    const existing = existingRead.record;
    if (existing) {
      if (!replayBindingsEqual(existing.binding, replayBinding)) return replayMismatch(existing);
      return replayExisting(existing.result, 'stored');
    }
    const inFlight = inFlightExecutions(store).get(replayBinding.missionId);
    if (inFlight) {
      if (!replayBindingsEqual(inFlight.binding, replayBinding)) return replayMismatch(inFlight);
      const existingInFlightResult = await inFlight.result;
      return replayExisting(existingInFlightResult, 'concurrent');
    }
  }

  // 7. Action policy gate — denied actions never reach the adapter.
  const policyDecision = evaluateRuntimeActionPolicy(task, {
    actionType: spec.policyActionType,
    target: spec.action,
    reason: request.policyContext?.reason ?? `Mission ${request.missionId} requested by ${request.actor.id}.`,
  });
  if (!policyDecision.allowed) {
    return refuse({
      status: policyDecision.approvalRequired ? 'approval_required' : 'denied',
      evidence: createEvidenceBundle(task),
      errors: [
        {
          code: policyDecision.approvalRequired ? 'APPROVAL_REQUIRED' : 'POLICY_DENIED',
          message: policyDecision.reasons.join(' '),
        },
      ],
      policyDecision,
      approvalDecision,
    });
  }

  // 8. Adapter execution — exceptions become truthful failures, never success.
  const executeAfterGates = async (): Promise<RuntimeMissionResult> => {
    // 8a. Durable execution claim — the last gate before a side effect, and
    // the only one that excludes *other processes*. Reached only after
    // validation, approval, and policy have already passed, so a refused
    // mission never consumes a claim. Stores without the seam keep their
    // original in-process behavior.
    let claim: RuntimeMissionClaimTicket | null = null;
    // Safe reference to the replay binding: the caller's raw key is replaced by
    // a domain-separated digest so run evidence can never leak it.
    let claimRef: RuntimeMissionRunClaimRef | null = replayBinding
      ? {
        idempotencyKeyHash: createMissionRunIdempotencyKeyHash(replayBinding.idempotencyKey),
        payloadHash: replayBinding.payloadHash,
        downstreamOperationType: replayBinding.downstreamOperationType,
        approvalAuthorityBindingHash: replayBinding.approvalAuthorityBindingHash ?? null,
        claimId: null,
      }
      : null;
    /**
     * A ledger write that fails *before* the adapter is invoked must stop the
     * mission: continuing would produce a side effect no run could account for.
     * Nothing has executed yet, so surrendering the claim is safe and keeps the
     * mission identity available for a corrected retry.
     */
    const abortUnauditable = (stage: string): RuntimeMissionResult => {
      let releaseConflict = false;
      if (claim && store) {
        try {
          const release = task.approvalRequired && store.retireClaim
            ? store.retireClaim({
              missionId: claim.missionId,
              claimId: claim.claimId,
              state: 'active',
            })
            : store.releaseExecution?.(claim);
          releaseConflict = release?.kind === 'conflict';
        } catch {
          releaseConflict = true;
        }
      }
      if (releaseConflict) {
        const unresolvedApprovalAuthority = task.approvalRequired
          && approvalDecision.authority
          && approvalManifest
          ? {
            ...approvalDecision.authority,
            repositoryId: approvalManifest.repositoryId,
            expectedHead: approvalManifest.expectedHead,
            refusalSignature: null,
          }
          : undefined;
        recordLedger({
          type: 'unresolved',
          claim: claimRef,
          detail: {
            code: 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST',
            message: 'The exact unexecuted claim could not be retired after a pre-adapter audit failure.',
          },
          ...(unresolvedApprovalAuthority
            ? { approvalAuthority: unresolvedApprovalAuthority }
            : {}),
        });
        return finish({
          status: 'failed',
          evidence: createEvidenceBundle(task),
          errors: [{
            code: 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST',
            message: 'The adapter was not invoked, but exact claim retirement could not be proven.',
          }],
          policyDecision,
          approvalDecision,
        });
      }
      // Best effort: if the ledger is writable enough to accept this, the run
      // terminates truthfully as never-executed. If it is not, the run stays
      // nonterminal, which is the fail-closed reading and is never repaired here.
      return refuse({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        errors: [{
          code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE',
          message: `The agent run ledger could not record "${stage}", so the adapter was not invoked.`,
        }],
        policyDecision,
        approvalDecision,
      });
    };

    if (replayBinding && store?.claimExecution) {
      const claimOutcome = store.claimExecution(replayBinding);
      switch (claimOutcome.kind) {
        case 'claimed':
          claim = claimOutcome.claim;
          if (claimRef) claimRef = { ...claimRef, claimId: claim.claimId };
          if (!recordLedger({ type: 'claim_acquired', claim: claimRef })) {
            return abortUnauditable('claim_acquired');
          }
          break;
        case 'already_completed':
          return replayExisting(claimOutcome.record.result, 'stored');
        case 'binding_mismatch':
          return replayMismatch(claimOutcome);
        case 'active_claim':
          // Another process owns execution authority. This run observed that
          // truthfully and never became a second execution.
          recordLedger({
            type: 'claim_blocked',
            claim: claimRef,
            detail: {
              code: 'RUNTIME_MISSION_CLAIM_ACTIVE',
              message: `Execution authority has been held since ${claimOutcome.heldSince}.`,
            },
          });
          return finish({
            status: 'unavailable',
            evidence: createEvidenceBundle(task),
            errors: [{
              code: 'RUNTIME_MISSION_CLAIM_ACTIVE',
              message: `Another process has held execution authority for this mission since ${claimOutcome.heldSince}; no second execution was attempted.`,
            }],
            policyDecision,
            approvalDecision,
          });
        case 'unresolved_outcome':
          // The *previous* run is the unresolved one. This run never gained
          // authority, so it is a refusal, not a second unresolved execution.
          return refuse({
            status: 'failed',
            evidence: createEvidenceBundle(task),
            errors: [{
              code: 'RUNTIME_MISSION_OUTCOME_UNRESOLVED',
              message: `A previous execution of this mission ended without a known outcome (${claimOutcome.reason}); it will not be retried automatically.`,
            }],
            policyDecision,
            approvalDecision,
          });
        case 'corrupted_state':
          return refuse({
            status: 'failed',
            evidence: createEvidenceBundle(task),
            errors: [{
              code: 'RUNTIME_DURABLE_STATE_UNREADABLE',
              message: `Durable mission state exists but could not be validated: ${claimOutcome.reason}`,
            }],
            policyDecision,
            approvalDecision,
          });
      }
    }

    if (task.approvalRequired) {
      const approvalStore = asDurableApprovalStore(store);
      if (
        !claim
        || !claimRef
        || !approvalStore
        || !store?.retireClaim
        || !approvalManifest
        || !approvalObservation
        || !approvalAuthorityBindingHash
        || !approvalDecision.authority
      ) {
        return abortUnauditable('approval_authority_guard_prerequisites');
      }

      const resumeLedgerAuthority: RuntimeMissionRunApprovalAuthorityRef = {
        ...approvalDecision.authority,
        repositoryId: approvalManifest.repositoryId,
        expectedHead: approvalManifest.expectedHead,
        refusalSignature: null,
      };
      type GuardAbandonOutcome = 'recorded' | 'abandon_failed' | 'ledger_failed';
      const abandonGuardClaim = (input: {
        reason: string;
        detail: { code: string; message: string };
        authority?: RuntimeMissionRunApprovalAuthorityRef;
      }): GuardAbandonOutcome => {
        if (!store.abandonExecution) return 'abandon_failed';
        try {
          store.abandonExecution(claim!, input.reason);
        } catch {
          return 'abandon_failed';
        }
        return recordLedger({
          type: 'unresolved',
          claim: claimRef,
          detail: input.detail,
          approvalAuthority: input.authority ?? resumeLedgerAuthority,
        }) ? 'recorded' : 'ledger_failed';
      };
      const failOnGuardAbandon = (outcome: Exclude<GuardAbandonOutcome, 'recorded'>): RuntimeMissionResult => finish({
        status: 'failed',
        evidence: createEvidenceBundle(task),
        policyDecision,
        approvalDecision,
        errors: [outcome === 'abandon_failed'
          ? {
            code: 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST',
            message: 'The adapter was not invoked, but the exact claim could not be proven unresolved after an approval guard persistence failure.',
          }
          : {
            code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE',
            message: 'The adapter was not invoked and the claim is unresolved, but that terminal state could not be projected to the run ledger.',
          }],
      });

      const refuseGuard = (input: {
        evidenceCode: RuntimeApprovalAuthorityEvidence['code'];
        runtimeCode: string;
        message: string;
        observedHead: string | null;
        trackedDirty: boolean | null;
        untrackedDirty: boolean | null;
      }): RuntimeMissionResult => {
        let refusalEvidence: RuntimeApprovalAuthorityEvidence;
        try {
          refusalEvidence = authorityEvidenceFor({
            event: 'authority_refused',
            code: input.evidenceCode,
            manifest: approvalManifest!,
            observation: approvalObservation!,
            bindingHash: approvalAuthorityBindingHash,
            observedHead: input.observedHead,
            trackedDirty: input.trackedDirty,
            untrackedDirty: input.untrackedDirty,
          });
          const publication = approvalStore.persistApprovalAuthorityEvidence(refusalEvidence);
          if (publication.status === 'conflict') {
            const abandon = abandonGuardClaim({
              reason: 'Approval guard refusal evidence conflicted with durable state.',
              detail: {
                code: 'RUNTIME_APPROVAL_EVIDENCE_CONFLICT',
                message: 'Approval guard refusal evidence could not be persisted immutably.',
              },
            });
            if (abandon !== 'recorded') {
              return failOnGuardAbandon(abandon);
            }
            return finish({
              status: 'failed', evidence: createEvidenceBundle(task), policyDecision, approvalDecision,
              errors: [{ code: 'RUNTIME_APPROVAL_EVIDENCE_CONFLICT', message: 'Approval guard refusal evidence could not be persisted immutably.' }],
            });
          }
        } catch (error) {
          const runtimeError = runtimeApprovalError(error, 'RUNTIME_APPROVAL_EVIDENCE_UNAVAILABLE');
          const abandon = abandonGuardClaim({
            reason: 'Approval guard refusal evidence could not be persisted.',
            detail: runtimeError,
          });
          if (abandon !== 'recorded') {
            return failOnGuardAbandon(abandon);
          }
          return finish({
            status: 'failed', evidence: createEvidenceBundle(task), policyDecision, approvalDecision,
            errors: [runtimeError],
          });
        }

        const authorityRef = missionApprovalAuthorityRef(
          approvalManifest!,
          approvalObservation!,
          approvalAuthorityBindingHash,
          refusalEvidence.evidenceHash,
          'refused'
        );
        approvalDecision = { ...approvalDecision, authority: authorityRef };
        if (!recordLedger({
          type: 'approval_authority_refused',
          claim: claimRef,
          detail: { code: input.runtimeCode, message: input.message },
          approvalAuthority: {
            ...authorityRef,
            repositoryId: approvalManifest!.repositoryId,
            expectedHead: approvalManifest!.expectedHead,
            refusalSignature: refusalEvidence.evidenceHash,
          },
        })) {
          const refusedLedgerAuthority: RuntimeMissionRunApprovalAuthorityRef = {
            ...authorityRef,
            repositoryId: approvalManifest!.repositoryId,
            expectedHead: approvalManifest!.expectedHead,
            refusalSignature: refusalEvidence.evidenceHash,
          };
          const abandon = abandonGuardClaim({
            reason: 'Approval guard refusal could not be projected to the run ledger.',
            detail: {
              code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE',
              message: 'Approval guard refusal was persisted but could not be recorded in the run ledger.',
            },
            authority: refusedLedgerAuthority,
          });
          if (abandon !== 'recorded') {
            return failOnGuardAbandon(abandon);
          }
          return finish({
            status: 'failed', evidence: createEvidenceBundle(task), policyDecision, approvalDecision,
            errors: [{ code: 'RUNTIME_RUN_LEDGER_UNAVAILABLE', message: 'Approval guard refusal was persisted but could not be recorded in the run ledger.' }],
          });
        }

        options.failureInjector?.(
          'after_approval_guard_refusal_evidence_before_claim_release',
          request
        );
        let release: RuntimeMissionClaimCasOutcome;
        try {
          release = store.retireClaim!({
            missionId: claim!.missionId,
            claimId: claim!.claimId,
            state: 'active',
          });
        } catch {
          release = {
            kind: 'conflict',
            reason: 'The exact approval-refused claim retirement threw before its absence was proven.',
          };
        }
        if (release.kind === 'conflict') {
          recordLedger({
            type: 'unresolved',
            claim: claimRef,
            detail: {
              code: 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST',
              message: 'The exact unexecuted claim could not be retired because its ownership changed.',
            },
            approvalAuthority: {
              ...authorityRef,
              repositoryId: approvalManifest!.repositoryId,
              expectedHead: approvalManifest!.expectedHead,
              refusalSignature: refusalEvidence.evidenceHash,
            },
          });
          return finish({
            status: 'failed', evidence: createEvidenceBundle(task), policyDecision, approvalDecision,
            errors: [{
              code: 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST',
              message: 'The approval guard refused execution, but exact claim retirement lost ownership; no adapter was invoked.',
            }],
          });
        }
        recordLedger({
          type: 'refused',
          claim: claimRef,
          detail: { code: input.runtimeCode, message: input.message },
          approvalAuthority: {
            ...authorityRef,
            repositoryId: approvalManifest!.repositoryId,
            expectedHead: approvalManifest!.expectedHead,
            refusalSignature: refusalEvidence.evidenceHash,
          },
        });
        return finish({
          status: 'validation_failed',
          evidence: createEvidenceBundle(task),
          errors: [{ code: input.runtimeCode, message: input.message }],
          policyDecision,
          approvalDecision,
        });
      };

      options.failureInjector?.('after_claim_acquisition_before_approval_guard', request);

      let currentManifest: RuntimeApprovalCheckpointManifest;
      let currentObservation: RuntimeApprovalObservation;
      try {
        const manifestRead = approvalStore.getApprovalCheckpointManifest(request.missionId);
        if (!manifestRead) {
          return refuseGuard({
            evidenceCode: 'APPROVAL_CHECKPOINT_MISSING',
            runtimeCode: 'RUNTIME_APPROVAL_CHECKPOINT_MISSING',
            message: 'The persisted approval checkpoint is missing at the authority decision point.',
            observedHead: null, trackedDirty: null, untrackedDirty: null,
          });
        }
        const observationRead = approvalStore.getApprovalObservation(request.missionId);
        if (!observationRead) {
          return refuseGuard({
            evidenceCode: 'APPROVAL_OBSERVATION_MISSING',
            runtimeCode: 'RUNTIME_APPROVAL_OBSERVATION_MISSING',
            message: 'The persisted approval observation is missing at the authority decision point.',
            observedHead: null, trackedDirty: null, untrackedDirty: null,
          });
        }
        currentManifest = manifestRead;
        currentObservation = observationRead;
        assertRuntimeApprovalObservationMatchesManifest(currentManifest, currentObservation);
      } catch (error) {
        const runtimeError = runtimeApprovalError(error, 'RUNTIME_APPROVAL_AUTHORITY_UNREADABLE');
        const evidenceCode = approvalEvidenceCodeForError(error);
        return refuseGuard({
          evidenceCode,
          runtimeCode: runtimeError.code,
          message: runtimeError.message,
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }

      if (currentManifest.manifestHash !== approvalManifest.manifestHash) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_MANIFEST_HASH_MISMATCH',
          runtimeCode: 'RUNTIME_APPROVAL_MANIFEST_HASH_MISMATCH',
          message: 'The checkpoint manifest changed before the authority decision.',
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }
      if (currentObservation.observationHash !== approvalObservation.observationHash) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_OBSERVATION_HASH_MISMATCH',
          runtimeCode: 'RUNTIME_APPROVAL_OBSERVATION_HASH_MISMATCH',
          message: 'The approval observation changed before the authority decision.',
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }
      if (currentObservation.status !== 'approved') {
        return refuseGuard({
          evidenceCode: 'APPROVAL_REJECTED',
          runtimeCode: 'RUNTIME_APPROVAL_REJECTED',
          message: 'The persisted approval observation is not approved.',
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }
      // Authoritative authenticity decision, taken on the observation just
      // re-read from durable storage. Everything before this proves the
      // approval is *well formed and bound*; only this proves it was *issued*
      // by an authority this Runtime trusts, which is what makes write access
      // to the state directory insufficient to authorize execution.
      const guardAuthenticity = options.approvalTrustStore!.verifyApprovalObservationAuthenticity(
        currentObservation,
      );
      if (!guardAuthenticity.ok) {
        return refuseGuard({
          evidenceCode: guardAuthenticity.code as RuntimeApprovalAuthorityEvidence['code'],
          runtimeCode: `RUNTIME_${guardAuthenticity.code}`,
          message: guardAuthenticity.message,
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }
      // Authoritative execution-time expiry decision. It is evaluated here,
      // after the claim is durably held and immediately before adapter entry,
      // so an approval that expires at any point before this instant cannot
      // authorize execution even though it was live when the resume began.
      if (isRuntimeApprovalObservationExpired(currentObservation, clock.nowInstant().getTime())) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_EXPIRED',
          runtimeCode: 'RUNTIME_APPROVAL_EXPIRED',
          message: 'The persisted approval expired before the authority decision.',
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }
      const reconstructedBindingHash = createApprovalAuthorityBindingHash(currentManifest, currentObservation);
      if (
        reconstructedBindingHash !== approvalAuthorityBindingHash
        || reconstructedBindingHash !== replayBinding!.approvalAuthorityBindingHash
      ) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_AUTHORITY_BINDING_MISMATCH',
          runtimeCode: 'RUNTIME_APPROVAL_AUTHORITY_BINDING_MISMATCH',
          message: 'The approval authority binding could not be reconstructed exactly.',
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }

      let inspection;
      try {
        inspection = inspectRuntimeApprovalRepository(currentManifest.repositoryRoot);
      } catch (error) {
        const runtimeError = runtimeApprovalError(error, 'RUNTIME_REPOSITORY_HEAD_UNAVAILABLE');
        const evidenceCode = approvalEvidenceCodeForError(error);
        return refuseGuard({
          evidenceCode,
          runtimeCode: runtimeError.code,
          message: runtimeError.message,
          observedHead: null, trackedDirty: null, untrackedDirty: null,
        });
      }
      if (inspection.repositoryId !== currentManifest.repositoryId) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_REPOSITORY_MISMATCH',
          runtimeCode: 'RUNTIME_APPROVAL_REPOSITORY_MISMATCH',
          message: 'The inspected checkout is not the repository bound by the approval checkpoint.',
          observedHead: inspection.head,
          trackedDirty: inspection.trackedDirty,
          untrackedDirty: inspection.untrackedDirty,
        });
      }
      if (inspection.head !== currentManifest.expectedHead) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_EXPECTED_HEAD_MISMATCH',
          runtimeCode: 'RUNTIME_REPOSITORY_HEAD_MISMATCH',
          message: 'The committed repository HEAD differs from the approval-bound HEAD.',
          observedHead: inspection.head,
          trackedDirty: inspection.trackedDirty,
          untrackedDirty: inspection.untrackedDirty,
        });
      }
      if (inspection.trackedDirty) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_REPOSITORY_TRACKED_DIRTY',
          runtimeCode: 'RUNTIME_REPOSITORY_TRACKED_DIRTY',
          message: 'Tracked repository state is dirty at the approval authority decision point.',
          observedHead: inspection.head,
          trackedDirty: true,
          untrackedDirty: inspection.untrackedDirty,
        });
      }
      if (inspection.untrackedDirty) {
        return refuseGuard({
          evidenceCode: 'APPROVAL_REPOSITORY_UNTRACKED_CONFLICT',
          runtimeCode: 'RUNTIME_REPOSITORY_UNTRACKED_DIRTY',
          message: 'Untracked repository state conflicts with the strict clean-state policy.',
          observedHead: inspection.head,
          trackedDirty: false,
          untrackedDirty: true,
        });
      }

      let acceptedEvidence: RuntimeApprovalAuthorityEvidence;
      try {
        acceptedEvidence = authorityEvidenceFor({
          event: 'authority_accepted',
          code: 'APPROVAL_AUTHORITY_ACCEPTED',
          manifest: currentManifest,
          observation: currentObservation,
          bindingHash: reconstructedBindingHash,
          observedHead: inspection.head,
          trackedDirty: false,
          untrackedDirty: false,
        });
        const publication = approvalStore.persistApprovalAuthorityEvidence(acceptedEvidence);
        if (publication.status === 'conflict') return abortUnauditable('approval_authority_evidence');
      } catch {
        return abortUnauditable('approval_authority_evidence');
      }
      const acceptedAuthorityRef = missionApprovalAuthorityRef(
        currentManifest,
        currentObservation,
        reconstructedBindingHash,
        acceptedEvidence.evidenceHash,
        'approved'
      );
      approvalDecision = { ...approvalDecision, authority: acceptedAuthorityRef };
      if (!recordLedger({
        type: 'approval_authority_accepted',
        claim: claimRef,
        approvalAuthority: {
          ...acceptedAuthorityRef,
          repositoryId: currentManifest.repositoryId,
          expectedHead: currentManifest.expectedHead,
          refusalSignature: null,
        },
      })) {
        return abortUnauditable('approval_authority_accepted');
      }
    }

    // Durably recorded *before* the adapter can produce a side effect, so a
    // process killed mid-adapter still leaves a discoverable nonterminal run.
    if (!recordLedger({ type: 'adapter_started', claim: claimRef })) {
      return abortUnauditable('adapter_started');
    }

    task = startExecution(task);
    let outcome: RuntimeMissionAdapterOutcome;
    // An adapter that returns `ok: false` reported a truthful, known outcome.
    // An adapter that *throws* did not: the side effect may or may not have
    // landed, so that claim must never be released for automatic retry.
    let adapterOutcomeUnknown = false;
    try {
      outcome = await adapter.execute(request, spec);
    } catch (error) {
      adapterOutcomeUnknown = true;
      outcome = {
        ok: false,
        status: 'failed',
        errors: [
          {
            code: 'ADAPTER_EXCEPTION',
            message: error instanceof Error ? error.message : String(error),
          },
        ],
      };
    }

    // The adapter has now run. From here on a ledger failure is recorded as a
    // warning and never converted into a retry: the side effect, if any,
    // already happened.
    const adapterFailure = outcome.errors?.[0];
    recordLedger(adapterOutcomeUnknown
      ? {
        type: 'adapter_threw',
        claim: claimRef,
        detail: {
          code: adapterFailure?.code ?? 'ADAPTER_EXCEPTION',
          message: adapterFailure?.message ?? 'The adapter threw before reporting an outcome.',
        },
      }
      : {
        type: 'adapter_returned',
        claim: claimRef,
        detail: outcome.ok || !adapterFailure
          ? null
          : { code: adapterFailure.code, message: adapterFailure.message },
      });

    const downstreamOutput = outcome.output !== null && typeof outcome.output === 'object'
      && !Array.isArray(outcome.output)
      ? outcome.output as Record<string, JsonValue>
      : null;
    const downstreamPost = downstreamOutput?.post !== null
      && typeof downstreamOutput?.post === 'object'
      && !Array.isArray(downstreamOutput.post)
      ? downstreamOutput.post as Record<string, JsonValue>
      : null;
    const exactQueueId = typeof downstreamPost?.id === 'string'
      && downstreamPost.id
      && downstreamPost.id === downstreamPost.id.trim()
      ? downstreamPost.id
      : null;
    if (outcome.ok && exactQueueId) {
      options.failureInjector?.(
        'after_runtime_receives_queue_id_before_result_persistence',
        request
      );
    }

    for (const evidenceInput of outcome.evidence ?? []) {
      task = attachEvidence(task, evidenceInput);
    }

    // 9. Validation + terminal transition, driven by the adapter's truthful outcome.
    task = startValidation(task);
    // Redacted here because this text is embedded into the task result summary,
    // which the runtime treats as caller-supplied safe text (see evidence.ts).
    const checkMessage =
      outcome.errors && outcome.errors.length > 0
        ? redactText(outcome.errors.map((error) => `${error.code}: ${error.message}`).join('; '))
        : undefined;
    const checks = [
      {
        command: `adapter:${adapter.id}:${spec.action}`,
        passed: outcome.ok,
        ...(checkMessage !== undefined ? { message: checkMessage } : {}),
      },
    ];
    const summary = outcome.ok
      ? `${spec.action} completed via ${adapter.id}.`
      : `${spec.action} did not complete: ${checkMessage ?? 'downstream failure'}.`;
    if (outcome.ok) {
      task = passValidation(task, { checks });
      task = completeTask(task, { summary, ...(outcome.output !== undefined ? { output: outcome.output } : {}) });
    } else {
      task = failValidation(task, { checks });
      task = failTask(task, { summary, ...(outcome.output !== undefined ? { output: outcome.output } : {}) });
    }

    const status: RuntimeMissionStatus = outcome.ok
      ? outcome.status === 'duplicate'
        ? 'duplicate'
        : 'succeeded'
      : outcome.status && outcome.status !== 'succeeded'
        ? outcome.status
        : 'failed';

    const draft: ResultDraft = {
      status,
      output: outcome.output ?? null,
      evidence: createEvidenceBundle(task),
      warnings: outcome.warnings,
      errors: outcome.errors,
      policyDecision,
      approvalDecision,
      idempotency: idempotencyKey
        ? { key: idempotencyKey, outcome: status === 'duplicate' ? 'duplicate' : 'first_execution' }
        : { key: null, outcome: 'not_applicable' },
    };
    let effectiveDraft = draft;
    let result = finish(draft);
    let outcomeUnresolved = adapterOutcomeUnknown;
    let unresolvedDetail: { code: string; message: string } | null = adapterOutcomeUnknown
      ? {
        code: 'RUNTIME_MISSION_OUTCOME_UNRESOLVED',
        message: 'The adapter threw before reporting an outcome, so the external side effect is unknown.',
      }
      : null;

    // 10. Only successful/duplicate downstream outcomes consume the Runtime
    // idempotency key. A refusal or unavailable dependency has no accepted side
    // effect to replay, and must remain retryable under corrected server truth.
    if (replayBinding && store && outcome.ok) {
      try {
        if (claim && store.completeExecution) {
          store.completeExecution(claim, { binding: replayBinding, result });
        } else {
          store.set({ binding: replayBinding, result });
        }
        // The durable mission result is committed. Only now may this run
        // become terminally successful.
        recordLedger({ type: 'result_persisted', claim: claimRef });
      } catch (error) {
        // The side effect already landed, so the mission still succeeded. What
        // failed is our ability to prove it later — leave the claim unresolved
        // so no other process re-executes, and say so in the result.
        const reason = error instanceof Error ? error.message : String(error);
        if (claim && store.abandonExecution) {
          try {
            store.abandonExecution(claim, `Durable completion record could not be persisted: ${reason}`);
          } catch {
            // Best effort: the claim file already blocks re-execution.
          }
        }
        recordLedger({
          type: 'persistence_failed',
          claim: claimRef,
          detail: { code: 'RUNTIME_DURABLE_RESULT_NOT_PERSISTED', message: reason },
        });
        outcomeUnresolved = true;
        unresolvedDetail = {
          code: 'RUNTIME_DURABLE_RESULT_NOT_PERSISTED',
          message: 'The action completed downstream but its durable completion record could not be persisted.',
        };
        effectiveDraft = {
          ...draft,
          warnings: [
            ...(draft.warnings ?? []),
            `The action completed downstream but its durable completion record could not be persisted (${reason}); this mission is now fail-closed and will not be retried automatically.`,
          ],
        };
        result = finish(effectiveDraft);
      }
    } else if (claim && store) {
      if (adapterOutcomeUnknown) {
        try {
          if (!store.abandonExecution) throw new Error('Durable unresolved transition is unavailable.');
          store.abandonExecution(
            claim,
            'The adapter threw before reporting an outcome, so the external side effect is unknown.'
          );
        } catch {
          effectiveDraft = {
            ...effectiveDraft,
            warnings: [
              ...(effectiveDraft.warnings ?? []),
              'The adapter outcome is unknown and the exact durable claim could not be proven unresolved; existing claim authority remains fail-closed.',
            ],
            errors: [
              ...(effectiveDraft.errors ?? []),
              {
                code: 'RUNTIME_DURABLE_CLAIM_STATE_UNPROVEN',
                message: 'The exact durable claim transition to unresolved state could not be proven.',
              },
            ],
          };
          result = finish(effectiveDraft);
        }
      } else {
        // The adapter reported a known failure with no accepted side effect,
        // so the mission identity stays available for a corrected retry.
        try {
          const release = store.releaseExecution?.(claim);
          if (release?.kind === 'conflict') {
            throw new Error('Exact durable claim retirement was not applied.');
          }
        } catch {
          outcomeUnresolved = true;
          unresolvedDetail = {
            code: 'RUNTIME_DURABLE_CLAIM_NOT_RELEASED',
            message: 'The adapter reported a known failure, but exact claim retirement could not be proven.',
          };
          effectiveDraft = {
            ...effectiveDraft,
            warnings: [
              ...(effectiveDraft.warnings ?? []),
              'The adapter reported a known failure, but the exact durable execution claim could not be retired; retries remain fail-closed.',
            ],
            errors: [
              ...(effectiveDraft.errors ?? []),
              {
                code: 'RUNTIME_DURABLE_CLAIM_NOT_RELEASED',
                message: 'The exact durable claim could not be retired after the known downstream failure.',
              },
            ],
          };
          result = finish(effectiveDraft);
        }
      }
    }

    // 11. Terminal run transition. Success is terminal only once the durable
    // mission result exists; an unknown outcome stays unresolved and is never
    // reinterpreted as either success or a retryable failure.
    const warningsBefore = ledgerWarnings.length;
    const resultRef = {
      status: result.status,
      completedAt: result.completedAt,
      durationMs: result.durationMs,
    };
    if (outcomeUnresolved) {
      recordLedger({
        type: 'unresolved',
        claim: claimRef,
        detail: unresolvedDetail ?? {
          code: 'RUNTIME_MISSION_OUTCOME_UNRESOLVED',
          message: 'The mission outcome or exact claim state is unresolved.',
        },
      });
    } else if (outcome.ok) {
      recordLedger({ type: 'completed', claim: claimRef, result: resultRef });
    } else {
      recordLedger({
        type: 'failed_known',
        claim: claimRef,
        result: resultRef,
        detail: adapterFailure
          ? { code: adapterFailure.code, message: adapterFailure.message }
          : null,
      });
    }
    // A failure to record the terminal transition never re-executes anything;
    // it only has to reach the caller, so the result is rebuilt to carry it.
    if (ledgerWarnings.length !== warningsBefore) result = finish(effectiveDraft);

    options.failureInjector?.('after_runtime_result_persistence', request, result);
    return result;
  };

  if (replayBinding && store) {
    const inFlight = inFlightExecutions(store);
    // Schedule execution in a microtask so the reservation is visible before
    // any adapter code can re-enter this runtime with the same scoped key.
    const execution = Promise.resolve().then(executeAfterGates);
    inFlight.set(replayBinding.missionId, { binding: replayBinding, result: execution });
    try {
      return await execution;
    } finally {
      if (inFlight.get(replayBinding.missionId)?.result === execution) {
        inFlight.delete(replayBinding.missionId);
      }
    }
  }
  return executeAfterGates();
}
