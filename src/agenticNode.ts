/**
 * CHANTER Agent Runtime — bounded agentic plan node execution (P0).
 *
 * `executeAgenticNode` runs exactly one node of a compiled agentic plan. It is
 * the Runtime's second execution unit, alongside `executeMission`, and the two
 * are deliberately different shapes: a mission is one *product action* routed to
 * a product adapter, whereas a node is one *bounded unit of intelligence* whose
 * capability, tools, budget, deadline, output schema, and evidence requirement
 * were all fixed by an approved plan before the worker existed.
 *
 * Ownership, stated precisely so it cannot drift:
 *
 *   - This module owns **enforcement of the bound**. It counts tool and model
 *     calls, refuses unlisted tools, enforces the deadline, validates the
 *     worker's structured output against the node's exact schema, enforces the
 *     evidence requirement, hashes the accepted output, and durably records that
 *     one worker invocation happened.
 *   - It owns **no orchestration policy**. It never chooses which node runs,
 *     never reads a dependency, never retries, never decides parallelism, and
 *     never marks a plan or mission complete. Those belong to the Governor
 *     (admission) and Operator (plan authority) respectively.
 *
 * The worker is the least trusted participant in the fabric, so every one of the
 * P0's worker restrictions is enforced here rather than requested of the worker:
 *
 *   | restriction                        | enforcement                            |
 *   | ---------------------------------- | -------------------------------------- |
 *   | cannot add capabilities            | capability arrives in the request; the |
 *   |                                    | worker context is frozen and carries   |
 *   |                                    | no mutator                             |
 *   | cannot change its budget           | counters live in this module's closure |
 *   | cannot invoke unlisted tools       | `boundedToolInvoker` allowlist         |
 *   | cannot write outside its path      | no filesystem capability is passed;    |
 *   |                                    | writes are a caller-supplied tool that |
 *   |                                    | must be on the allowlist               |
 *   | cannot spawn uncontrolled subagents| the context exposes no executor        |
 *   | cannot claim acceptance w/o evidence| `evidencePolicy` is checked after the |
 *   |                                    | worker returns, before success         |
 *   | cannot mark the mission complete   | no field of the result says so         |
 *
 * ## Durable worker record and the interruption window
 *
 * A node execution has two commits, owned by two different authorities:
 *
 *   1. the Runtime durably records **"this worker ran and produced exactly
 *      this"** (`recordWorkerOutcome`), and
 *   2. the caller durably records **"the plan node is complete"**.
 *
 * The window between them is a real interruption boundary, and it is the one the
 * P0's node-recovery proof interrupts. Because (1) is already durable, a later
 * reconcile *finds the existing worker result* rather than guessing, and the
 * resume that follows commits that exact result without a second worker call.
 * That is why the record store is a required collaborator for any node whose
 * re-execution would not be free: without it, "did this already run?" is
 * unanswerable and the only safe answer would be to refuse forever.
 */
import { createHash } from 'node:crypto';
import type { JsonValue } from './types.js';
import { redactJsonValue, redactText } from './redaction.js';
import {
  canonicalizeAgenticSchema,
  validateAgenticOutput,
  type AgenticOutputSchema,
  type AgenticSchemaIssue,
} from './agenticNodeSchema.js';
import type { RealAIValueInput } from './realAIValueContract.js';
import {
  createMissionValueObservation,
  type MissionRealAIValueObservation,
} from './missionValueObservation.js';
import { SystemTemporalClock, type TemporalClock } from './temporalAuthority.js';

export const AGENTIC_NODE_CONTRACT_VERSION = 'chanter.agentic-node.v1' as const;

/** Domain separator for the accepted structured-output digest. */
export const AGENTIC_NODE_OUTPUT_HASH_DOMAIN = 'chanter.agentic-node.output.v1' as const;

/** Domain separator for the durable execution identity a record is stored under. */
export const AGENTIC_NODE_EXECUTION_HASH_DOMAIN = 'chanter.agentic-node.execution.v1' as const;

export const AGENTIC_NODE_LIMITS = Object.freeze({
  maxIdentifierLength: 200,
  maxToolNameLength: 120,
  maxAllowedTools: 16,
  maxEvidencePerNode: 64,
  maxEvidenceLabelLength: 400,
  maxErrorsPerNode: 32,
  maxToolCallCeiling: 256,
  maxModelCallCeiling: 64,
});

// ---------------------------------------------------------------------------
// Closed-world classification shared with the plan authority
// ---------------------------------------------------------------------------

export type AgenticRiskClass = 'read_only' | 'local_write' | 'external_write' | 'irreversible';

export type AgenticVerifiabilityClass =
  | 'deterministic'
  | 'evidence_verifiable'
  | 'human_judgment_required';

/**
 * What a capability changes outside its own durable record.
 *
 * `simulated_external` is a real classification, not a softer name for
 * `external`. It marks a write that goes through a connector standing in for an
 * external system while that connector's entire state lives in local storage
 * this fabric owns. The distinction matters in the direction that protects the
 * outside world: `external` means a real third-party system changed, and the
 * plan authority refuses to register any capability declaring it. Classifying a
 * simulated connector write as `local_artifact` would have been the dishonest
 * alternative — it is not an artifact — and classifying it as `external` would
 * have made the honest thing impossible to express.
 */
export type AgenticSideEffectClass =
  | 'none'
  | 'local_artifact'
  | 'simulated_external'
  | 'external';

/**
 * Ordered by increasing cost and decreasing determinism. The plan authority's
 * router prefers the earliest kind that is sufficient; the Runtime only records
 * which kind was selected and refuses a worker registered under another one.
 */
export type AgenticWorkerKind = 'deterministic_tool' | 'structured_local_worker' | 'model_worker';

export type AgenticNodeStatus =
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'validation_failed'
  | 'duplicate'
  | 'unavailable'
  | 'budget_exceeded'
  | 'deadline_exceeded';

export type AgenticNodeIdempotencyOutcome = 'first_execution' | 'duplicate' | 'not_applicable';

export type AgenticNodeErrorCode =
  | 'AGENTIC_NODE_REQUEST_INVALID'
  | 'AGENTIC_NODE_WORKER_UNAVAILABLE'
  | 'AGENTIC_NODE_WORKER_KIND_MISMATCH'
  | 'AGENTIC_NODE_RISK_CLASS_UNSUPPORTED'
  | 'AGENTIC_NODE_TOOL_NOT_ALLOWED'
  | 'AGENTIC_NODE_TOOL_BUDGET_EXCEEDED'
  | 'AGENTIC_NODE_MODEL_BUDGET_EXCEEDED'
  | 'AGENTIC_NODE_DEADLINE_EXCEEDED'
  | 'AGENTIC_NODE_OUTPUT_SCHEMA_VIOLATION'
  | 'AGENTIC_NODE_EVIDENCE_REQUIRED'
  | 'AGENTIC_NODE_EVIDENCE_UNRESOLVED'
  | 'AGENTIC_NODE_WORKER_FAILED'
  | 'AGENTIC_NODE_WORKER_THREW'
  | 'AGENTIC_NODE_RECORD_STORE_REQUIRED'
  | 'AGENTIC_NODE_IDEMPOTENCY_BINDING_MISMATCH'
  | 'AGENTIC_NODE_EXECUTION_IN_FLIGHT';

export interface AgenticNodeError {
  readonly code: AgenticNodeErrorCode;
  readonly message: string;
}

// ---------------------------------------------------------------------------
// Request contract
// ---------------------------------------------------------------------------

export interface AgenticNodeIdentity {
  readonly missionId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly traceId: string;
}

/**
 * Hard ceilings for one node execution.
 *
 * Every field is a *maximum*, never an allowance to be topped up: the worker
 * receives no way to read or change them, and exceeding one is a typed terminal
 * outcome rather than a retry signal.
 */
export interface AgenticNodeBudget {
  readonly maxToolCalls: number;
  readonly maxModelCalls: number;
  /** Wall-clock ceiling measured from the moment this call begins. */
  readonly maxDurationMs: number;
  /** `null` when no token ceiling applies to this capability. */
  readonly maxTokens: number | null;
  /** `null` when no monetary ceiling applies to this capability. */
  readonly maxCostMicros: number | null;
}

export interface AgenticNodeEvidencePolicy {
  /** Minimum accepted evidence items a successful execution must emit. */
  readonly minimumItems: number;
  /**
   * When true, every emitted evidence item must reference an id the caller
   * supplied in `acceptedContextIds`. This is what stops a worker from citing a
   * source that was never admitted by the verified context compiler.
   */
  readonly requireAcceptedContextReference: boolean;
}

export interface AgenticNodeCapabilityBinding {
  readonly capabilityId: string;
  readonly workerKind: AgenticWorkerKind;
  readonly riskClass: AgenticRiskClass;
  readonly verifiability: AgenticVerifiabilityClass;
  readonly sideEffectClass: AgenticSideEffectClass;
  /** Exact closed allowlist. An empty list means the worker may call no tool. */
  readonly allowedTools: readonly string[];
  readonly outputSchema: AgenticOutputSchema;
  readonly evidencePolicy: AgenticNodeEvidencePolicy;
}

export interface AgenticNodeRequest {
  readonly identity: AgenticNodeIdentity;
  readonly capability: AgenticNodeCapabilityBinding;
  /** Exact bounded input the plan compiler fixed for this node. */
  readonly input: JsonValue;
  readonly budget: AgenticNodeBudget;
  /** ISO-8601 instant after which this node may no longer run. */
  readonly deadlineAt: string;
  /** Stable execution identity. Two calls carrying the same key are one execution. */
  readonly idempotencyKey: string;
  /**
   * Context item ids the verified context compiler accepted for this node.
   * Evidence may only cite these when the evidence policy requires it.
   */
  readonly acceptedContextIds: readonly string[];
  /** Optional Real AI Value factors. Absent means no observation is fabricated. */
  readonly valueFactors?: RealAIValueInput;
}

// ---------------------------------------------------------------------------
// Evidence, cost, and result
// ---------------------------------------------------------------------------

export type AgenticEvidenceKind =
  | 'context_reference'
  | 'tool_output'
  | 'derived_claim'
  | 'artifact';

export interface AgenticNodeEvidenceDraft {
  readonly kind: AgenticEvidenceKind;
  readonly label: string;
  /** The accepted context item or tool call this evidence rests on. */
  readonly sourceReference: string;
  /** The exact bytes being attested. Hashed here; never stored verbatim. */
  readonly content: JsonValue;
}

export interface AgenticNodeEvidence {
  readonly evidenceId: string;
  readonly kind: AgenticEvidenceKind;
  readonly label: string;
  readonly sourceReference: string;
  readonly contentHash: string;
}

export interface AgenticNodeToolCallRecord {
  readonly tool: string;
  readonly outcome: 'ok' | 'refused' | 'failed';
  readonly requestHash: string;
  readonly latencyMs: number;
}

export interface AgenticNodeModelCall {
  readonly model: string;
  /** `null` when the provider reported no usage; never estimated. */
  readonly tokens: number | null;
  /** `null` when the provider reported no price; never estimated. */
  readonly costMicros: number | null;
}

/**
 * Measured cost only.
 *
 * `tokenCost` and `monetaryCostMicros` stay `null` unless a model call actually
 * reported them. An unmeasured cost is reported as unmeasured; it is never
 * inferred from call counts, because a fabricated number is worse than an
 * absent one for every decision this value feeds.
 */
export interface AgenticNodeCost {
  readonly toolCalls: number;
  readonly modelCalls: number;
  readonly tokenCost: number | null;
  readonly monetaryCostMicros: number | null;
}

export interface AgenticNodeResult {
  readonly schemaVersion: typeof AGENTIC_NODE_CONTRACT_VERSION;
  readonly identity: AgenticNodeIdentity;
  readonly capabilityId: string;
  readonly workerKind: AgenticWorkerKind;
  readonly status: AgenticNodeStatus;
  /** Present only when the output passed its exact schema. */
  readonly structuredOutput: JsonValue | null;
  /** Digest of the accepted output. `null` whenever no output was accepted. */
  readonly outputHash: string | null;
  readonly evidence: readonly AgenticNodeEvidence[];
  readonly toolCallRecords: readonly AgenticNodeToolCallRecord[];
  readonly cost: AgenticNodeCost;
  readonly latencyMs: number;
  readonly valueObservation: MissionRealAIValueObservation | null;
  readonly idempotencyOutcome: AgenticNodeIdempotencyOutcome;
  readonly typedError: AgenticNodeError | null;
  readonly errors: readonly AgenticNodeError[];
  readonly startedAt: string;
  readonly completedAt: string;
}

// ---------------------------------------------------------------------------
// Worker port
// ---------------------------------------------------------------------------

/** The only tool surface a worker is given. Unlisted tools are refused here. */
export interface AgenticNodeToolInvoker {
  invoke(tool: string, request: JsonValue): Promise<JsonValue>;
}

/**
 * Everything a worker may see. Frozen, and deliberately carrying no mutator, no
 * executor, no filesystem handle, and no budget setter — a worker cannot widen
 * its own authority because it is never handed anything that could.
 */
export interface AgenticNodeWorkerContext {
  readonly missionId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly capabilityId: string;
  readonly workerKind: AgenticWorkerKind;
  readonly input: JsonValue;
  readonly acceptedContextIds: readonly string[];
  readonly deadlineAt: string;
  readonly tools: AgenticNodeToolInvoker;
  /** Reports one model invocation's measured usage. Counted against the budget. */
  readonly recordModelCall: (call: AgenticNodeModelCall) => void;
}

export interface AgenticNodeWorkerOutcome {
  readonly ok: boolean;
  /** Refines a failure. Ignored when `ok` is true. */
  readonly status?: Extract<AgenticNodeStatus, 'failed' | 'denied' | 'validation_failed' | 'unavailable'>;
  readonly structuredOutput?: JsonValue;
  readonly evidence?: readonly AgenticNodeEvidenceDraft[];
  readonly errors?: readonly AgenticNodeError[];
}

export interface AgenticNodeWorker {
  readonly workerId: string;
  readonly capabilityId: string;
  readonly kind: AgenticWorkerKind;
  execute(context: AgenticNodeWorkerContext): Promise<AgenticNodeWorkerOutcome>;
}

export interface AgenticNodeWorkerRegistry {
  resolve(capabilityId: string): AgenticNodeWorker | undefined;
  list(): readonly AgenticNodeWorker[];
}

/** Registering two workers for one capability is a wiring bug and throws. */
export function createAgenticWorkerRegistry(
  workers: readonly AgenticNodeWorker[],
): AgenticNodeWorkerRegistry {
  const byCapability = new Map<string, AgenticNodeWorker>();
  for (const worker of workers) {
    if (byCapability.has(worker.capabilityId)) {
      throw new Error(`Duplicate agentic worker registered for capability "${worker.capabilityId}".`);
    }
    byCapability.set(worker.capabilityId, worker);
  }
  return {
    resolve: (capabilityId) => byCapability.get(capabilityId),
    list: () => [...byCapability.values()],
  };
}

// ---------------------------------------------------------------------------
// Durable worker record store
// ---------------------------------------------------------------------------

/** What the Runtime durably knows about one node execution identity. */
export interface AgenticNodeWorkerRecord {
  readonly idempotencyKey: string;
  readonly executionHash: string;
  readonly capabilityId: string;
  readonly status: AgenticNodeStatus;
  readonly structuredOutput: JsonValue | null;
  readonly outputHash: string | null;
  readonly evidence: readonly AgenticNodeEvidence[];
  readonly toolCallRecords: readonly AgenticNodeToolCallRecord[];
  readonly cost: AgenticNodeCost;
  readonly latencyMs: number;
  readonly typedError: AgenticNodeError | null;
  readonly recordedAt: string;
}

export type AgenticNodeClaimOutcome =
  | 'claimed'
  | 'already_recorded'
  | 'in_flight'
  | 'binding_mismatch';

/**
 * Durable memory of worker invocations.
 *
 * `claim` must be atomic against concurrent callers, and `recordWorkerOutcome`
 * must be durable before it returns — those two properties are the whole reason
 * a reconcile can prove a worker already ran instead of re-running it.
 */
export interface AgenticNodeRecordStore {
  /** Refuses an existing completed or in-flight authority whose execution hash differs. */
  claim(idempotencyKey: string, executionHash: string): AgenticNodeClaimOutcome;
  recordWorkerOutcome(record: AgenticNodeWorkerRecord): void;
  read(idempotencyKey: string): AgenticNodeWorkerRecord | null;
  /** Releases a claim that provably produced no worker invocation. */
  releaseClaim(idempotencyKey: string): void;
}

/** In-memory store. Suitable for single-process tests; never for recovery proofs. */
export function createInMemoryAgenticNodeRecordStore(): AgenticNodeRecordStore {
  const claims = new Map<string, string>();
  const records = new Map<string, AgenticNodeWorkerRecord>();
  return {
    claim(idempotencyKey, executionHash) {
      const recorded = records.get(idempotencyKey);
      if (recorded) {
        return recorded.executionHash === executionHash ? 'already_recorded' : 'binding_mismatch';
      }
      const claimedExecutionHash = claims.get(idempotencyKey);
      if (claimedExecutionHash !== undefined) {
        return claimedExecutionHash === executionHash ? 'in_flight' : 'binding_mismatch';
      }
      claims.set(idempotencyKey, executionHash);
      return 'claimed';
    },
    recordWorkerOutcome(record) {
      records.set(record.idempotencyKey, record);
      claims.delete(record.idempotencyKey);
    },
    read: (idempotencyKey) => records.get(idempotencyKey) ?? null,
    releaseClaim: (idempotencyKey) => {
      claims.delete(idempotencyKey);
    },
  };
}

// ---------------------------------------------------------------------------
// Canonical hashing
// ---------------------------------------------------------------------------

/** Order-insensitive canonical JSON. Object key order never changes a digest. */
export function canonicalizeAgenticJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeAgenticJson(item as JsonValue)).join(',')}]`;
  const entries = Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeAgenticJson(item as JsonValue)}`);
  return `{${entries.join(',')}}`;
}

function digest(domain: string, payload: string): string {
  return createHash('sha256').update(domain).update(' ').update(payload).digest('hex');
}

/** Digest of one accepted structured output, bound to the schema it satisfied. */
export function createAgenticOutputHash(output: JsonValue, schema: AgenticOutputSchema): string {
  return digest(
    AGENTIC_NODE_OUTPUT_HASH_DOMAIN,
    `${canonicalizeAgenticSchema(schema)} ${canonicalizeAgenticJson(output)}`,
  );
}

/**
 * Digest of everything that defines *what this execution is*.
 *
 * Stored alongside the durable record so a replay under the same idempotency key
 * but different bounds is detectable rather than silently reused.
 */
export function createAgenticExecutionHash(request: AgenticNodeRequest): string {
  return digest(
    AGENTIC_NODE_EXECUTION_HASH_DOMAIN,
    canonicalizeAgenticJson({
      missionId: request.identity.missionId,
      planId: request.identity.planId,
      nodeId: request.identity.nodeId,
      capabilityId: request.capability.capabilityId,
      workerKind: request.capability.workerKind,
      riskClass: request.capability.riskClass,
      allowedTools: [...request.capability.allowedTools].sort(),
      outputSchema: canonicalizeAgenticSchema(request.capability.outputSchema),
      input: request.input,
      budget: {
        maxToolCalls: request.budget.maxToolCalls,
        maxModelCalls: request.budget.maxModelCalls,
        maxDurationMs: request.budget.maxDurationMs,
        maxTokens: request.budget.maxTokens,
        maxCostMicros: request.budget.maxCostMicros,
      },
      acceptedContextIds: [...request.acceptedContextIds].sort(),
    }),
  );
}

function evidenceId(nodeId: string, index: number, contentHash: string): string {
  return `${nodeId}:e${String(index + 1).padStart(2, '0')}:${contentHash.slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

function boundedIdentifier(value: unknown, field: string, errors: AgenticNodeError[]): void {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0
    || value.length > AGENTIC_NODE_LIMITS.maxIdentifierLength) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: `${field} must be an exact bounded identifier.`,
    });
  }
}

function nonNegativeInteger(value: unknown, field: string, ceiling: number, errors: AgenticNodeError[]): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > ceiling) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: `${field} must be an integer between 0 and ${ceiling}.`,
    });
  }
}

function validateRequest(request: AgenticNodeRequest): AgenticNodeError[] {
  const errors: AgenticNodeError[] = [];
  boundedIdentifier(request.identity?.missionId, 'identity.missionId', errors);
  boundedIdentifier(request.identity?.planId, 'identity.planId', errors);
  boundedIdentifier(request.identity?.nodeId, 'identity.nodeId', errors);
  boundedIdentifier(request.identity?.traceId, 'identity.traceId', errors);
  boundedIdentifier(request.capability?.capabilityId, 'capability.capabilityId', errors);
  boundedIdentifier(request.idempotencyKey, 'idempotencyKey', errors);

  const tools = request.capability?.allowedTools;
  if (!Array.isArray(tools) || tools.length > AGENTIC_NODE_LIMITS.maxAllowedTools) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: `capability.allowedTools must be a list of at most ${AGENTIC_NODE_LIMITS.maxAllowedTools} tools.`,
    });
  } else {
    for (const tool of tools) {
      if (typeof tool !== 'string' || !tool || tool.length > AGENTIC_NODE_LIMITS.maxToolNameLength) {
        errors.push({
          code: 'AGENTIC_NODE_REQUEST_INVALID',
          message: 'capability.allowedTools entries must be exact bounded tool names.',
        });
        break;
      }
    }
  }

  nonNegativeInteger(request.budget?.maxToolCalls, 'budget.maxToolCalls', AGENTIC_NODE_LIMITS.maxToolCallCeiling, errors);
  nonNegativeInteger(request.budget?.maxModelCalls, 'budget.maxModelCalls', AGENTIC_NODE_LIMITS.maxModelCallCeiling, errors);
  if (typeof request.budget?.maxDurationMs !== 'number' || !Number.isFinite(request.budget.maxDurationMs)
    || request.budget.maxDurationMs <= 0) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: 'budget.maxDurationMs must be a positive number of milliseconds.',
    });
  }

  if (typeof request.deadlineAt !== 'string' || Number.isNaN(Date.parse(request.deadlineAt))) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: 'deadlineAt must be a valid ISO-8601 instant.',
    });
  }

  if (!Array.isArray(request.acceptedContextIds)) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: 'acceptedContextIds must be an array of accepted context item ids.',
    });
  }

  const policy = request.capability?.evidencePolicy;
  if (!policy || typeof policy.minimumItems !== 'number' || !Number.isInteger(policy.minimumItems)
    || policy.minimumItems < 0 || policy.minimumItems > AGENTIC_NODE_LIMITS.maxEvidencePerNode) {
    errors.push({
      code: 'AGENTIC_NODE_REQUEST_INVALID',
      message: 'capability.evidencePolicy.minimumItems must be a bounded non-negative integer.',
    });
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface ExecuteAgenticNodeOptions {
  readonly workers: AgenticNodeWorkerRegistry;
  /**
   * Durable memory of worker invocations. Required: without it the Runtime
   * cannot answer "has this already run?", and answering that wrongly is
   * exactly the duplicate-execution failure this fabric exists to prevent.
   */
  readonly recordStore: AgenticNodeRecordStore;
  /** Caller-supplied tool surface. Only allowlisted names ever reach it. */
  readonly tools?: AgenticNodeToolInvoker;
  readonly clock?: TemporalClock;
  /**
   * Interruption boundaries for recovery proofs. Throwing from the injector
   * aborts at exactly that point; the durable state on either side is the
   * property under test.
   */
  readonly failureInjector?: (
    boundary:
      | 'after_claim_before_worker'
      | 'after_worker_before_record'
      | 'after_record_before_return',
    request: AgenticNodeRequest,
  ) => void;
}

/**
 * Risk classes this Runtime is permitted to execute at all.
 *
 * `external_write` was refused here until P0-C, on the stated grounds that
 * "there is nothing in this fabric that could make one safe". That was true when
 * it was written and is no longer: a compensable target now exists, and the
 * admission conditions live where they can be checked against a specific
 * binding rather than asserted globally — an Operator mission carrying this risk
 * class must bind a connector declaring `real_sandbox`, exposing a compensation
 * method, and reachable only through a capability whose side-effect class agrees
 * with its risk class.
 *
 * `irreversible` stays refused, and that is now the load-bearing line. An effect
 * that cannot be removed is not made acceptable by approving it, and no
 * downstream check could recover from admitting one here.
 */
const EXECUTABLE_RISK_CLASSES: ReadonlySet<AgenticRiskClass> = new Set<AgenticRiskClass>([
  'read_only',
  'local_write',
  'external_write',
]);

interface Accounting {
  toolCalls: number;
  modelCalls: number;
  tokenCost: number | null;
  monetaryCostMicros: number | null;
  readonly toolCallRecords: AgenticNodeToolCallRecord[];
}

function emptyCost(accounting: Accounting): AgenticNodeCost {
  return {
    toolCalls: accounting.toolCalls,
    modelCalls: accounting.modelCalls,
    tokenCost: accounting.tokenCost,
    monetaryCostMicros: accounting.monetaryCostMicros,
  };
}

class BoundedExecutionError extends Error {
  constructor(
    readonly status: AgenticNodeStatus,
    readonly typed: AgenticNodeError,
  ) {
    super(typed.message);
    this.name = 'BoundedExecutionError';
  }
}

/**
 * Wraps the caller's tool surface with the node's exact allowlist and budget.
 *
 * The allowlist is checked before the tool port is reached, so an unlisted call
 * never becomes an observable request — refusing after the call would already
 * have leaked the side effect the allowlist exists to prevent.
 */
function boundedToolInvoker(
  request: AgenticNodeRequest,
  options: ExecuteAgenticNodeOptions,
  accounting: Accounting,
  clock: TemporalClock,
): AgenticNodeToolInvoker {
  const allowed = new Set(request.capability.allowedTools);
  return {
    async invoke(tool, toolRequest) {
      const requestHash = digest(AGENTIC_NODE_OUTPUT_HASH_DOMAIN, canonicalizeAgenticJson(toolRequest));
      if (!allowed.has(tool)) {
        accounting.toolCallRecords.push({ tool, outcome: 'refused', requestHash, latencyMs: 0 });
        throw new BoundedExecutionError('denied', {
          code: 'AGENTIC_NODE_TOOL_NOT_ALLOWED',
          message: `Tool "${redactText(tool)}" is not on this node's allowlist.`,
        });
      }
      if (accounting.toolCalls >= request.budget.maxToolCalls) {
        accounting.toolCallRecords.push({ tool, outcome: 'refused', requestHash, latencyMs: 0 });
        throw new BoundedExecutionError('budget_exceeded', {
          code: 'AGENTIC_NODE_TOOL_BUDGET_EXCEEDED',
          message: `Node exhausted its budget of ${request.budget.maxToolCalls} tool calls.`,
        });
      }
      if (clock.nowInstant().getTime() > Date.parse(request.deadlineAt)) {
        accounting.toolCallRecords.push({ tool, outcome: 'refused', requestHash, latencyMs: 0 });
        throw new BoundedExecutionError('deadline_exceeded', {
          code: 'AGENTIC_NODE_DEADLINE_EXCEEDED',
          message: 'Node deadline elapsed before the tool call could be issued.',
        });
      }
      if (!options.tools) {
        accounting.toolCallRecords.push({ tool, outcome: 'refused', requestHash, latencyMs: 0 });
        throw new BoundedExecutionError('unavailable', {
          code: 'AGENTIC_NODE_WORKER_UNAVAILABLE',
          message: 'No tool surface is wired for this Runtime.',
        });
      }
      accounting.toolCalls += 1;
      const startedAt = clock.monotonicNowMs();
      try {
        const response = await options.tools.invoke(tool, toolRequest);
        accounting.toolCallRecords.push({
          tool,
          outcome: 'ok',
          requestHash,
          latencyMs: Math.round(clock.monotonicNowMs() - startedAt),
        });
        return response;
      } catch (error) {
        accounting.toolCallRecords.push({
          tool,
          outcome: 'failed',
          requestHash,
          latencyMs: Math.round(clock.monotonicNowMs() - startedAt),
        });
        throw error;
      }
    },
  };
}

function acceptEvidence(
  request: AgenticNodeRequest,
  drafts: readonly AgenticNodeEvidenceDraft[],
): { evidence: AgenticNodeEvidence[]; errors: AgenticNodeError[] } {
  const errors: AgenticNodeError[] = [];
  const accepted = new Set(request.acceptedContextIds);
  const evidence: AgenticNodeEvidence[] = [];

  if (drafts.length > AGENTIC_NODE_LIMITS.maxEvidencePerNode) {
    errors.push({
      code: 'AGENTIC_NODE_EVIDENCE_UNRESOLVED',
      message: `A node may emit at most ${AGENTIC_NODE_LIMITS.maxEvidencePerNode} evidence items.`,
    });
    return { evidence, errors };
  }

  for (let index = 0; index < drafts.length; index += 1) {
    const draft = drafts[index];
    /* c8 ignore next -- unreachable: index is bounded by drafts.length. */
    if (!draft) continue;
    if (typeof draft.label !== 'string' || !draft.label
      || draft.label.length > AGENTIC_NODE_LIMITS.maxEvidenceLabelLength) {
      errors.push({
        code: 'AGENTIC_NODE_EVIDENCE_UNRESOLVED',
        message: `Evidence item ${index + 1} has no bounded label.`,
      });
      continue;
    }
    if (typeof draft.sourceReference !== 'string' || !draft.sourceReference) {
      errors.push({
        code: 'AGENTIC_NODE_EVIDENCE_UNRESOLVED',
        message: `Evidence item ${index + 1} carries no source reference.`,
      });
      continue;
    }
    // A worker may not cite a source the context compiler never admitted. This
    // is the one check that makes "cited" mean "verifiable" downstream rather
    // than "the worker wrote a plausible-looking identifier".
    if (request.capability.evidencePolicy.requireAcceptedContextReference
      && !accepted.has(draft.sourceReference)) {
      errors.push({
        code: 'AGENTIC_NODE_EVIDENCE_UNRESOLVED',
        message: `Evidence item ${index + 1} cites a source that was not accepted for this node.`,
      });
      continue;
    }
    const contentHash = digest(
      AGENTIC_NODE_OUTPUT_HASH_DOMAIN,
      canonicalizeAgenticJson(redactJsonValue(draft.content)),
    );
    evidence.push({
      evidenceId: evidenceId(request.identity.nodeId, index, contentHash),
      kind: draft.kind,
      label: redactText(draft.label),
      sourceReference: draft.sourceReference,
      contentHash,
    });
  }

  if (errors.length === 0 && evidence.length < request.capability.evidencePolicy.minimumItems) {
    errors.push({
      code: 'AGENTIC_NODE_EVIDENCE_REQUIRED',
      message:
        `This capability requires at least ${request.capability.evidencePolicy.minimumItems} evidence items; `
        + `${evidence.length} were emitted.`,
    });
  }
  return { evidence, errors };
}

function schemaIssueErrors(issues: readonly AgenticSchemaIssue[]): AgenticNodeError[] {
  return issues.slice(0, AGENTIC_NODE_LIMITS.maxErrorsPerNode).map((issue) => ({
    code: 'AGENTIC_NODE_OUTPUT_SCHEMA_VIOLATION' as const,
    message: `${issue.path}: ${issue.message}`,
  }));
}

/**
 * Executes exactly one bounded agentic plan node.
 *
 * Never throws for an execution outcome: every refusal, budget exhaustion,
 * schema violation, and worker failure is returned as a typed non-success
 * result, so a caller's plan authority always has a durable answer to persist.
 */
export async function executeAgenticNode(
  request: AgenticNodeRequest,
  options: ExecuteAgenticNodeOptions,
): Promise<AgenticNodeResult> {
  const clock = options.clock ?? new SystemTemporalClock();
  const startedAt = clock.nowInstant().toISOString();
  const startedMs = clock.monotonicNowMs();
  const accounting: Accounting = {
    toolCalls: 0,
    modelCalls: 0,
    tokenCost: null,
    monetaryCostMicros: null,
    toolCallRecords: [],
  };

  const finish = (
    status: AgenticNodeStatus,
    fields: {
      structuredOutput?: JsonValue | null;
      outputHash?: string | null;
      evidence?: readonly AgenticNodeEvidence[];
      errors?: readonly AgenticNodeError[];
      idempotencyOutcome?: AgenticNodeIdempotencyOutcome;
      latencyMs?: number;
      cost?: AgenticNodeCost;
      toolCallRecords?: readonly AgenticNodeToolCallRecord[];
    } = {},
  ): AgenticNodeResult => {
    const errors = (fields.errors ?? []).slice(0, AGENTIC_NODE_LIMITS.maxErrorsPerNode);
    return {
      schemaVersion: AGENTIC_NODE_CONTRACT_VERSION,
      identity: request.identity,
      capabilityId: request.capability?.capabilityId ?? '',
      workerKind: request.capability?.workerKind ?? 'deterministic_tool',
      status,
      structuredOutput: fields.structuredOutput ?? null,
      outputHash: fields.outputHash ?? null,
      evidence: fields.evidence ?? [],
      toolCallRecords: fields.toolCallRecords ?? accounting.toolCallRecords,
      cost: fields.cost ?? emptyCost(accounting),
      latencyMs: fields.latencyMs ?? Math.round(clock.monotonicNowMs() - startedMs),
      valueObservation: null,
      idempotencyOutcome: fields.idempotencyOutcome ?? 'not_applicable',
      typedError: errors[0] ?? null,
      errors,
      startedAt,
      completedAt: clock.nowInstant().toISOString(),
    };
  };

  // -- 1. Shape ------------------------------------------------------------
  const shapeErrors = validateRequest(request);
  if (shapeErrors.length > 0) return finish('validation_failed', { errors: shapeErrors });

  const executionHash = createAgenticExecutionHash(request);
  const existing = options.recordStore.read(request.idempotencyKey);
  const refuseIdempotencyBindingMismatch = (): AgenticNodeResult => finish('validation_failed', {
    errors: [{
      code: 'AGENTIC_NODE_IDEMPOTENCY_BINDING_MISMATCH',
      message: 'The idempotency key is already bound to a different agentic node execution request.',
    }],
  });
  if (existing && existing.executionHash !== executionHash) {
    return refuseIdempotencyBindingMismatch();
  }

  // -- 2. Risk class -------------------------------------------------------
  if (!EXECUTABLE_RISK_CLASSES.has(request.capability.riskClass)) {
    return finish('denied', {
      errors: [{
        code: 'AGENTIC_NODE_RISK_CLASS_UNSUPPORTED',
        message: `Risk class "${request.capability.riskClass}" is not executable by this Runtime.`,
      }],
    });
  }

  // -- 3. Worker resolution ------------------------------------------------
  const worker = options.workers.resolve(request.capability.capabilityId);
  if (!worker) {
    return finish('unavailable', {
      errors: [{
        code: 'AGENTIC_NODE_WORKER_UNAVAILABLE',
        message: `No worker is registered for capability "${request.capability.capabilityId}".`,
      }],
    });
  }
  if (worker.kind !== request.capability.workerKind) {
    return finish('denied', {
      errors: [{
        code: 'AGENTIC_NODE_WORKER_KIND_MISMATCH',
        message:
          `Capability "${request.capability.capabilityId}" was routed to a ${request.capability.workerKind}, `
          + `but the registered worker is a ${worker.kind}.`,
      }],
    });
  }

  // -- 4. Durable replay ---------------------------------------------------
  if (existing) {
    // The worker already ran under this identity. Returning the recorded result
    // — rather than re-running — is what makes reconcile and replay free of
    // duplicate side effects.
    return {
      ...finish(existing.status === 'succeeded' ? 'duplicate' : existing.status, {
        structuredOutput: existing.structuredOutput,
        outputHash: existing.outputHash,
        evidence: existing.evidence,
        toolCallRecords: existing.toolCallRecords,
        cost: existing.cost,
        latencyMs: existing.latencyMs,
        idempotencyOutcome: 'duplicate',
        errors: existing.typedError ? [existing.typedError] : [],
      }),
    };
  }

  const claim = options.recordStore.claim(request.idempotencyKey, executionHash);
  if (claim === 'already_recorded') {
    const recorded = options.recordStore.read(request.idempotencyKey);
    /* c8 ignore next 3 -- unreachable: `already_recorded` implies a readable record. */
    if (!recorded) {
      return finish('unavailable', {
        errors: [{ code: 'AGENTIC_NODE_RECORD_STORE_REQUIRED', message: 'Durable record vanished after being claimed.' }],
      });
    }
    if (recorded.executionHash !== executionHash) {
      return refuseIdempotencyBindingMismatch();
    }
    return finish(recorded.status === 'succeeded' ? 'duplicate' : recorded.status, {
      structuredOutput: recorded.structuredOutput,
      outputHash: recorded.outputHash,
      evidence: recorded.evidence,
      toolCallRecords: recorded.toolCallRecords,
      cost: recorded.cost,
      latencyMs: recorded.latencyMs,
      idempotencyOutcome: 'duplicate',
      errors: recorded.typedError ? [recorded.typedError] : [],
    });
  }
  if (claim === 'binding_mismatch') {
    return refuseIdempotencyBindingMismatch();
  }
  if (claim === 'in_flight') {
    return finish('unavailable', {
      errors: [{
        code: 'AGENTIC_NODE_EXECUTION_IN_FLIGHT',
        message: 'Another execution already holds this node execution claim.',
      }],
    });
  }

  // -- 5. Deadline ---------------------------------------------------------
  if (clock.nowInstant().getTime() > Date.parse(request.deadlineAt)) {
    options.recordStore.releaseClaim(request.idempotencyKey);
    return finish('deadline_exceeded', {
      errors: [{
        code: 'AGENTIC_NODE_DEADLINE_EXCEEDED',
        message: 'Node deadline elapsed before the worker was invoked.',
      }],
    });
  }

  options.failureInjector?.('after_claim_before_worker', request);

  // -- 6. Bounded worker invocation ---------------------------------------
  const context: AgenticNodeWorkerContext = Object.freeze({
    missionId: request.identity.missionId,
    planId: request.identity.planId,
    nodeId: request.identity.nodeId,
    capabilityId: request.capability.capabilityId,
    workerKind: request.capability.workerKind,
    input: request.input,
    acceptedContextIds: Object.freeze([...request.acceptedContextIds]),
    deadlineAt: request.deadlineAt,
    tools: boundedToolInvoker(request, options, accounting, clock),
    recordModelCall: (call: AgenticNodeModelCall) => {
      if (accounting.modelCalls >= request.budget.maxModelCalls) {
        throw new BoundedExecutionError('budget_exceeded', {
          code: 'AGENTIC_NODE_MODEL_BUDGET_EXCEEDED',
          message: `Node exhausted its budget of ${request.budget.maxModelCalls} model calls.`,
        });
      }
      accounting.modelCalls += 1;
      if (call.tokens !== null) accounting.tokenCost = (accounting.tokenCost ?? 0) + call.tokens;
      if (call.costMicros !== null) {
        accounting.monetaryCostMicros = (accounting.monetaryCostMicros ?? 0) + call.costMicros;
      }
    },
  });

  let status: AgenticNodeStatus;
  let structuredOutput: JsonValue | null = null;
  let outputHash: string | null = null;
  let evidence: readonly AgenticNodeEvidence[] = [];
  let errors: AgenticNodeError[] = [];

  try {
    const outcome = await worker.execute(context);
    if (!outcome.ok) {
      status = outcome.status ?? 'failed';
      errors = [...(outcome.errors ?? [])];
      if (errors.length === 0) {
        errors = [{
          code: 'AGENTIC_NODE_WORKER_FAILED',
          message: 'The worker reported failure without a typed error.',
        }];
      }
    } else {
      const produced = outcome.structuredOutput ?? null;
      const validation = produced === null
        ? { ok: false as const, issues: [{ code: 'MISSING_FIELD' as const, path: '$', message: 'Worker produced no structured output.' }] }
        : validateAgenticOutput(produced, request.capability.outputSchema);
      if (!validation.ok) {
        status = 'validation_failed';
        errors = schemaIssueErrors(validation.issues);
      } else {
        const accepted = acceptEvidence(request, outcome.evidence ?? []);
        if (accepted.errors.length > 0) {
          status = 'validation_failed';
          errors = accepted.errors;
        } else {
          status = 'succeeded';
          structuredOutput = redactJsonValue(produced as JsonValue);
          outputHash = createAgenticOutputHash(structuredOutput, request.capability.outputSchema);
          evidence = accepted.evidence;
        }
      }
    }
  } catch (error) {
    if (error instanceof BoundedExecutionError) {
      status = error.status;
      errors = [error.typed];
    } else {
      status = 'failed';
      errors = [{
        code: 'AGENTIC_NODE_WORKER_THREW',
        message: redactText(error instanceof Error ? error.message : String(error)),
      }];
    }
  }

  // A worker that overran its wall-clock ceiling is reported as such even if it
  // eventually returned: the bound is the contract, not a best effort.
  const latencyMs = Math.round(clock.monotonicNowMs() - startedMs);
  if (status === 'succeeded' && latencyMs > request.budget.maxDurationMs) {
    status = 'deadline_exceeded';
    structuredOutput = null;
    outputHash = null;
    evidence = [];
    errors = [{
      code: 'AGENTIC_NODE_DEADLINE_EXCEEDED',
      message: `Worker ran ${latencyMs}ms, exceeding its ${request.budget.maxDurationMs}ms ceiling.`,
    }];
  }

  options.failureInjector?.('after_worker_before_record', request);

  // -- 7. Durable record of the one worker invocation ----------------------
  const cost = emptyCost(accounting);
  options.recordStore.recordWorkerOutcome({
    idempotencyKey: request.idempotencyKey,
    executionHash,
    capabilityId: request.capability.capabilityId,
    status,
    structuredOutput,
    outputHash,
    evidence,
    toolCallRecords: accounting.toolCallRecords,
    cost,
    latencyMs,
    typedError: errors[0] ?? null,
    recordedAt: clock.nowInstant().toISOString(),
  });

  options.failureInjector?.('after_record_before_return', request);

  const result = finish(status, {
    structuredOutput,
    outputHash,
    evidence,
    errors,
    idempotencyOutcome: 'first_execution',
    latencyMs,
    cost,
  });

  if (status !== 'succeeded' || !request.valueFactors) return result;
  return {
    ...result,
    valueObservation: createMissionValueObservation({
      missionId: request.identity.missionId,
      traceId: request.identity.traceId,
      product: 'operator',
      action: request.capability.capabilityId,
      factors: request.valueFactors,
    }),
  };
}
