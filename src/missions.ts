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
  type RuntimeMissionRunScope,
  type RuntimeMissionRunTransition,
} from './missionRunLedger.js';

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
  releaseExecution?(claim: RuntimeMissionClaimTicket): void;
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
  callerKey: string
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
    && left.downstreamOperationType === right.downstreamOperationType;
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

export interface ExecuteMissionOptions {
  registry: RuntimeMissionAdapterRegistry;
  idempotencyStore?: RuntimeMissionIdempotencyStore;
  /**
   * Optional durable Agent Run Ledger. It records what happened and never
   * authorizes anything: execution authority stays with the idempotency
   * claim. Omitting it leaves runtime behavior exactly as it was.
   */
  runLedger?: RuntimeMissionRunLedger;
  failureInjector?: (
    boundary:
      | 'after_runtime_receives_queue_id_before_result_persistence'
      | 'after_runtime_result_persistence',
    request: RuntimeMissionRequest,
    result?: RuntimeMissionResult
  ) => void;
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
  const replayBinding = idempotencyKey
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
    });
  };
  if (replayBinding && store) {
    const existingRead = readStoredRecord(replayBinding.missionId);
    if (!existingRead.ok) return failClosedOnState(existingRead.error);
    const existing = existingRead.record;
    if (existing) {
      if (!replayBindingsEqual(existing.binding, replayBinding)) {
        return replayMismatch(existing);
      }
      return replayExisting(existing.result, 'stored');
    }
    const inFlight = inFlightExecutions(store).get(replayBinding.missionId);
    if (inFlight) {
      if (!replayBindingsEqual(inFlight.binding, replayBinding)) {
        return replayMismatch(inFlight);
      }
      const existingInFlightResult = await inFlight.result;
      return replayExisting(existingInFlightResult, 'concurrent');
    }
  }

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
  const approvalDecision: RuntimeMissionApprovalDecision = {
    required: task.approvalRequired,
    approved: approvalDecisionDefault.approved,
    approvedBy: approvalDecisionDefault.approvedBy,
  };
  if (task.approvalRequired) {
    task = requireApproval(task);
    if (request.approval?.approved === true && approvalDecision.approvedBy) {
      task = approveTask(task, approvalDecision.approvedBy, request.approval.note);
    } else {
      return refuse({
        status: 'approval_required',
        evidence: createEvidenceBundle(task),
        errors: [
          {
            code: 'APPROVAL_REQUIRED',
            message: `Action "${spec.action}" requires explicit approval (approved=true with approvedBy) before it can execute.`,
          },
        ],
        approvalDecision,
      });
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
      if (claim && store) store.releaseExecution?.(claim);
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
        store.abandonExecution?.(
          claim,
          'The adapter threw before reporting an outcome, so the external side effect is unknown.'
        );
      } else {
        // The adapter reported a known failure with no accepted side effect,
        // so the mission identity stays available for a corrected retry.
        store.releaseExecution?.(claim);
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
        detail: {
          code: 'RUNTIME_MISSION_OUTCOME_UNRESOLVED',
          message: adapterOutcomeUnknown
            ? 'The adapter threw before reporting an outcome, so the external side effect is unknown.'
            : 'The action completed downstream but its durable completion record could not be persisted.',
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
