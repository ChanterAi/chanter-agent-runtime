/**
 * CHANTER Agent Runtime — governed provider-backed model execution port.
 *
 * This is the one place in CHANTER OS where a probabilistic model is actually
 * invoked. It exists in the Runtime, and nowhere else, for a single reason: a
 * bound must be enforced by whatever performs the action it bounds. The Operator
 * decides *which* capability may use *which* reviewed binding; the Governor
 * decides *whether the node may run at all*; this module decides nothing — it
 * enforces, measures, and records.
 *
 * ## What a model is permitted to be here
 *
 * A model is a **bounded transformation from admitted context to a closed
 * structured document**. It is not an agent. It receives:
 *
 *   - only context the verified context compiler admitted;
 *   - a bounded system instruction and a bounded task statement;
 *   - a JSON-schema projection of the node's exact output contract.
 *
 * It receives no tool, no shell, no filesystem, no network, and no way to spawn
 * anything. The provider call is *this module's* execution port, not a tool
 * handed to the model — which is why "the model called an unlisted tool" is not
 * a scenario that needs guarding: the mechanism does not exist on the model's
 * side of the boundary.
 *
 * ## The three durable facts
 *
 * Every invocation produces exactly one `AgenticProviderUsageRecord`, written
 * the instant the provider's outcome is known and *before* the worker returns.
 * That ordering is the whole safety property. It means:
 *
 *   1. a crash after the provider answered still leaves proof it answered;
 *   2. a reconcile can read that proof instead of guessing;
 *   3. a replay finds it and does not pay twice.
 *
 * The only window in which a charge can exist without a durable record is the
 * in-flight HTTP request itself — which is precisely why a timeout is treated as
 * an *unknown* outcome requiring reconciliation rather than a failure eligible
 * for retry or fallback.
 *
 * ## Cost honesty
 *
 * `monetaryCostMicros` is `null` unless it was genuinely measured, and every
 * `null` carries a machine-readable reason. Unpriced local compute is reported
 * as unpriced, not as zero: zero is a claim about an invoice that does not
 * exist. Correspondingly, a node that declares a `maxCostMicros` ceiling against
 * a binding whose cost cannot be measured is **refused before the call**, since
 * a ceiling nobody can evaluate is not a ceiling.
 */
import { createHash } from 'node:crypto';
import type { JsonValue } from './types.js';
import { redactText } from './redaction.js';
import {
  agenticSchemaToJsonSchema,
  canonicalizeAgenticSchema,
  validateAgenticOutput,
  type AgenticOutputSchema,
} from './agenticNodeSchema.js';
import { canonicalizeAgenticJson } from './agenticNode.js';
import { SystemTemporalClock, type TemporalClock } from './temporalAuthority.js';

export const AGENTIC_MODEL_PROVIDER_CONTRACT_VERSION = 'chanter.agentic-model-provider.v1' as const;

const PROVIDER_REQUEST_HASH_DOMAIN = 'chanter.agentic-model-provider.request.v1';
const PROVIDER_RAW_RESPONSE_HASH_DOMAIN = 'chanter.agentic-model-provider.raw-response.v1';
const PROVIDER_RESPONSE_HASH_DOMAIN = 'chanter.agentic-model-provider.response.v1';

export const AGENTIC_MODEL_PROVIDER_LIMITS = Object.freeze({
  /**
   * Characters permitted per token of declared input budget.
   *
   * A deterministic prompt-size ceiling that can be enforced *before* any
   * provider sees the bytes. It is intentionally not called a token count: token
   * counts are the provider's to report, and this fabric never estimates one and
   * then presents it as measured.
   */
  charsPerInputTokenBound: 4,
  maxFallbackDepth: 4,
  maxAdmittedContextItems: 64,
  maxContextItemChars: 20_000,
  maxInstructionChars: 8_000,
});

// ---------------------------------------------------------------------------
// Binding registry
// ---------------------------------------------------------------------------

/** How this binding's monetary cost becomes knowable, if it does at all. */
export type AgenticProviderCostMode =
  /** The provider returns a charge with the response; it is measured, not derived. */
  | 'provider_reported'
  /** Cost is computed from measured tokens and a versioned, reviewed price snapshot. */
  | 'local_price_snapshot'
  /** No invoice exists for this binding. Cost stays `null` and no ceiling is enforceable. */
  | 'unpriced_local_compute';

/**
 * A versioned price contract.
 *
 * `pricingRevision` is mandatory whenever prices are present: a cost computed
 * from an unversioned price table cannot be re-derived later, and a number that
 * cannot be re-derived is not evidence.
 */
export interface AgenticProviderPricing {
  readonly costMode: AgenticProviderCostMode;
  readonly pricingRevision: string | null;
  readonly inputMicrosPerMillionTokens: number | null;
  readonly outputMicrosPerMillionTokens: number | null;
  /** Machine-readable explanation held whenever cost will be reported as `null`. */
  readonly unpricedReason: string | null;
}

/**
 * When a failed provider outcome may be attempted again.
 *
 * Deliberately tiny. Only an outcome that provably never reached the provider is
 * retryable, because every other failure leaves the question "was I charged?"
 * open, and re-asking a question whose answer might be "yes" is how one call
 * becomes two charges.
 */
export interface AgenticProviderRetryPolicy {
  readonly maxAttempts: number;
  readonly fallbackOnRateLimit: boolean;
}

export interface AgenticProviderBinding {
  readonly bindingId: string;
  readonly providerName: string;
  /** Which registered adapter performs the transport for this binding. */
  readonly adapterId: string;
  readonly modelId: string;
  readonly enabled: boolean;
  readonly structuredOutputMode: 'json_schema' | 'json_object';
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly pricing: AgenticProviderPricing;
  readonly retryPolicy: AgenticProviderRetryPolicy;
  /** Next binding to try, or `null` for a terminal fallback. */
  readonly fallbackBindingId: string | null;
  readonly dataHandlingClass: 'local_process_only' | 'external_processor';
  readonly mode: 'test' | 'live';
}

export interface AgenticProviderBindingRegistry {
  resolve(bindingId: string): AgenticProviderBinding | null;
  list(): readonly AgenticProviderBinding[];
}

/**
 * Builds a closed binding registry.
 *
 * Every structural obligation is checked here, at construction, rather than at
 * first use: a malformed binding must be impossible to hold, not merely
 * impossible to reach along today's code path.
 */
export function createAgenticProviderBindingRegistry(
  bindings: readonly AgenticProviderBinding[],
): AgenticProviderBindingRegistry {
  const byId = new Map<string, AgenticProviderBinding>();
  for (const binding of bindings) {
    if (byId.has(binding.bindingId)) {
      throw new Error(`Provider binding "${binding.bindingId}" is registered twice.`);
    }
    if (!binding.bindingId || !binding.providerName || !binding.adapterId || !binding.modelId) {
      throw new Error(`Provider binding "${binding.bindingId}" is missing a required identity field.`);
    }
    if (binding.maxOutputTokens <= 0 || binding.maxContextTokens <= 0 || binding.timeoutMs <= 0) {
      throw new Error(`Provider binding "${binding.bindingId}" declares a non-positive bound.`);
    }
    if (binding.retryPolicy.maxAttempts < 1) {
      throw new Error(`Provider binding "${binding.bindingId}" declares fewer than one attempt.`);
    }
    const { pricing } = binding;
    const priced = pricing.costMode === 'local_price_snapshot';
    if (priced && (pricing.pricingRevision === null
      || pricing.inputMicrosPerMillionTokens === null
      || pricing.outputMicrosPerMillionTokens === null)) {
      throw new Error(
        `Provider binding "${binding.bindingId}" computes cost locally but declares no versioned price snapshot.`,
      );
    }
    if (pricing.costMode === 'unpriced_local_compute' && !pricing.unpricedReason) {
      throw new Error(`Provider binding "${binding.bindingId}" reports no cost but states no reason.`);
    }
    byId.set(binding.bindingId, Object.freeze({ ...binding }));
  }
  // A fallback naming a binding nobody registered would fail closed at the worst
  // possible moment — after the primary already failed.
  for (const binding of byId.values()) {
    if (binding.fallbackBindingId !== null && !byId.has(binding.fallbackBindingId)) {
      throw new Error(
        `Provider binding "${binding.bindingId}" falls back to unregistered binding `
        + `"${binding.fallbackBindingId}".`,
      );
    }
    let cursor: string | null = binding.fallbackBindingId;
    const seen = new Set<string>([binding.bindingId]);
    while (cursor !== null) {
      if (seen.has(cursor)) {
        throw new Error(`Provider binding "${binding.bindingId}" declares a cyclic fallback chain.`);
      }
      seen.add(cursor);
      cursor = byId.get(cursor)?.fallbackBindingId ?? null;
    }
  }
  const frozen = Object.freeze([...byId.values()]);
  return {
    resolve: (bindingId) => byId.get(bindingId) ?? null,
    list: () => frozen,
  };
}

// ---------------------------------------------------------------------------
// Request and result contracts
// ---------------------------------------------------------------------------

/** One admitted context item, exactly as the verified context compiler admitted it. */
export interface AgenticAdmittedContextItem {
  readonly contextItemId: string;
  readonly sourceType: string;
  readonly sourceIdentity: string;
  readonly scope: string;
  readonly content: string;
}

export interface AgenticGovernedModelRequest {
  readonly missionId: string;
  readonly planId: string;
  readonly nodeId: string;
  /** The node execution identity. Provider call keys are derived from it. */
  readonly idempotencyKey: string;
  readonly capabilityId: string;
  readonly bindingId: string;
  readonly attempt: number;
  readonly systemInstruction: string;
  readonly taskStatement: string;
  readonly admittedContext: readonly AgenticAdmittedContextItem[];
  readonly outputSchema: AgenticOutputSchema;
  readonly evidenceRequirement: {
    readonly minimumCitations: number;
    readonly citableContextIds: readonly string[];
  };
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxTotalTokens: number;
  readonly maxCostMicros: number | null;
  readonly deadlineAt: string;
  readonly signal?: AbortSignal;
}

export type AgenticProviderFailureKind =
  /** The transport never established; no request reached the provider. */
  | 'provider_unavailable'
  | 'provider_rate_limited'
  /** The outcome is genuinely unknown. Never retried, never fallen back from. */
  | 'provider_timeout'
  | 'provider_cancelled'
  | 'provider_error'
  | 'malformed_structured_output'
  | 'usage_not_reported'
  | 'budget_violation'
  | 'cost_ceiling_unenforceable'
  | 'binding_unavailable';

export interface AgenticProviderFailure {
  readonly kind: AgenticProviderFailureKind;
  readonly code: string;
  readonly message: string;
  /**
   * Whether the provider may have performed work this fabric was charged for.
   * `true` forces reconciliation and forbids both retry and fallback.
   */
  readonly outcomeUnknown: boolean;
}

export type AgenticProviderFallbackDecision =
  | 'not_required'
  | 'fallback_used'
  | 'fallback_declined_by_policy'
  | 'fallback_forbidden_unknown_outcome'
  | 'fallback_exhausted';

export type AgenticMonetaryCostSource =
  | 'provider_reported'
  | 'local_price_snapshot'
  | 'unpriced_local_compute'
  | 'not_measured';

// ---------------------------------------------------------------------------
// Billing reconciliation
// ---------------------------------------------------------------------------

/**
 * How an external charge was independently re-established.
 *
 * `provider_generation_lookup` means the provider was asked, through a separate
 * authenticated read, what it actually charged for this exact generation. That
 * is genuinely independent of the inference response — a different endpoint,
 * queried after the fact, keyed by the provider's own record id.
 *
 * There is deliberately no member for a price list, a calculator, or a
 * dashboard figure. None of those is evidence of a charge; they are evidence of
 * a rate, and a rate reconciles nothing.
 */
export type AgenticBillingEvidenceType = 'provider_generation_lookup' | 'none';

export type AgenticReconciliationVerdict =
  /** Both amounts present and within the documented rounding granularity. */
  | 'matched'
  /** Both amounts present and materially different. Never silently accepted. */
  | 'mismatched'
  /** Evidence was sought and could not be obtained. Not a match, not a failure. */
  | 'unavailable'
  /** No reconciliation applies — an unbilled or unpriced binding. */
  | 'not_attempted';

/**
 * Costs are recorded in whole micros, so a charge and the evidence for it can
 * legitimately differ by less than one micro purely through rounding. One micro
 * is a millionth of a dollar; a discrepancy that small is arithmetic, not a
 * billing disagreement.
 */
export const AGENTIC_RECONCILIATION_TOLERANCE_MICROS = 1;

/**
 * How many times a lookup may re-ask before it gives up.
 *
 * A provider's billing record is written *after* the completion returns, so the
 * first lookup races the provider's own bookkeeping and legitimately finds
 * nothing. Re-asking is therefore part of reading the record correctly, not a
 * retry of a failed operation — and it must be bounded, because "keep asking"
 * against a record that will never exist is an unbounded wait dressed as
 * diligence.
 *
 * The inline budget is deliberately small: it runs on the node's critical path
 * after a charge is already durable, and a charge that stays unconfirmed for a
 * few seconds is recoverable by the standalone pass, whereas a node that hangs
 * for a minute confirming bookkeeping is not.
 */
export const AGENTIC_RECONCILIATION_INLINE_MAX_ATTEMPTS = 5;
/** The standalone pass runs off the critical path, so it can afford to wait. */
export const AGENTIC_RECONCILIATION_STANDALONE_MAX_ATTEMPTS = 8;
/** First backoff step. Each subsequent wait doubles, capped by the ceiling. */
export const AGENTIC_RECONCILIATION_RETRY_BASE_MS = 500;
export const AGENTIC_RECONCILIATION_RETRY_CEILING_MS = 4_000;

export interface AgenticProviderReconciliation {
  readonly evidenceType: AgenticBillingEvidenceType;
  readonly verdict: AgenticReconciliationVerdict;
  /**
   * How many lookups were actually issued to reach this verdict.
   *
   * Reported rather than inferred: it is the only way to tell a record that was
   * there immediately from one that took four polls, and it is the number that
   * proves the polling stayed bounded. `0` means no lookup was attempted at all.
   */
  readonly attempts: number;
  /** The provider's own authoritative charge for this generation, in micros. */
  readonly externalAmountMicros: number | null;
  /** `external − recorded`. `null` when either side is absent. */
  readonly deltaMicros: number | null;
  /**
   * The endpoint the billing counterparty actually routed to. Provenance only:
   * it is *not* the charge, and must never be substituted for one.
   */
  readonly upstreamProvider: string | null;
  readonly upstreamRequestId: string | null;
  /**
   * What the counterparty itself paid upstream, when it reports that. Useful
   * provenance, and explicitly **not** CHANTER's spend — CHANTER's spend is what
   * its own billing counterparty charged it.
   */
  readonly upstreamInferenceCostMicros: number | null;
  readonly detail: string | null;
  readonly checkedAt: string | null;
}

/** A reconciliation that was never attempted, for bindings that cannot be billed. */
export const AGENTIC_RECONCILIATION_NOT_ATTEMPTED: AgenticProviderReconciliation = Object.freeze({
  evidenceType: 'none',
  verdict: 'not_attempted',
  attempts: 0,
  externalAmountMicros: null,
  deltaMicros: null,
  upstreamProvider: null,
  upstreamRequestId: null,
  upstreamInferenceCostMicros: null,
  detail: null,
  checkedAt: null,
});

/**
 * Converts a provider-reported amount in whole currency units into micros.
 *
 * Rounds **up** for any positive amount, so a real charge smaller than one micro
 * can never be recorded as zero. Reporting `0` for money that was actually spent
 * is the same class of error as reporting `0` for an unmeasured cost, and this
 * fabric refuses both.
 */
export function currencyToMicros(amount: number | null | undefined): number | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
  if (amount === 0) return 0;
  const micros = amount * 1_000_000;
  // Binary floating point cannot represent most decimal amounts exactly, so a
  // charge of exactly N micros can arrive as N + 3e-14. Rounding up blindly
  // would inflate every such charge by a micro *and* make an exactly-matching
  // reconciliation read as a mismatch. So representation noise is absorbed
  // first, and only a genuine fraction of a micro rounds up.
  const nearestWhole = Math.round(micros);
  const resolved = Math.abs(micros - nearestWhole) < 1e-6 ? nearestWhole : Math.ceil(micros);
  return Math.max(1, resolved);
}

/**
 * The durable record of exactly one provider invocation.
 *
 * Carries hashes rather than payloads on purpose. `rawResponseHash` proves what
 * the provider actually returned — including any hidden reasoning it may have
 * emitted — without that reasoning ever becoming a stored artifact. Only the
 * accepted structured document survives, and only after it passed the node's
 * closed schema.
 */
export interface AgenticProviderUsageRecord {
  readonly schemaVersion: typeof AGENTIC_MODEL_PROVIDER_CONTRACT_VERSION;
  readonly providerCallKey: string;
  readonly missionId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly idempotencyKey: string;
  readonly capabilityId: string;
  readonly bindingId: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly mode: 'test' | 'live';
  readonly attempt: number;
  readonly providerRequestId: string | null;
  readonly requestHash: string;
  readonly rawResponseHash: string | null;
  readonly responseHash: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly monetaryCostMicros: number | null;
  readonly monetaryCostSource: AgenticMonetaryCostSource;
  readonly monetaryCostUnavailableReason: string | null;
  readonly pricingRevision: string | null;
  readonly latencyMs: number;
  readonly finishReason: string | null;
  readonly typedError: AgenticProviderFailure | null;
  readonly fallbackDecision: AgenticProviderFallbackDecision;
  readonly fallbackFromBindingId: string | null;
  readonly evidenceReferencesCited: readonly string[];
  /**
   * Independent evidence for this charge, attached *after* the row is durable.
   *
   * Deliberately a second write rather than part of the first: the charge
   * already happened when the provider answered, so recording it must not wait
   * on a further network round trip that could fail or crash. A charge with
   * unavailable reconciliation is a known cost; a charge lost while trying to
   * reconcile it is an untracked one.
   */
  readonly reconciliation: AgenticProviderReconciliation;
  readonly recordedAt: string;
}

export interface AgenticGovernedModelOutcome {
  readonly ok: boolean;
  /** Present only when the document passed the node's closed output schema. */
  readonly structuredOutput: JsonValue | null;
  /** Every provider invocation this call made, primary first, in order. */
  readonly usage: readonly AgenticProviderUsageRecord[];
  readonly failure: AgenticProviderFailure | null;
  readonly reconciliationRequired: boolean;
}

// ---------------------------------------------------------------------------
// Adapter port
// ---------------------------------------------------------------------------

/** Exactly what an adapter is handed. It never sees the node, the plan, or the budget. */
export interface AgenticProviderDispatch {
  readonly binding: AgenticProviderBinding;
  readonly systemInstruction: string;
  readonly userInput: string;
  readonly jsonSchema: JsonValue;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/**
 * What an adapter returns.
 *
 * `rawResponseText` is hashed by this module and then dropped. An adapter must
 * never place credentials, authorization headers, or provider URLs into it.
 */
export interface AgenticProviderRawResult {
  readonly ok: boolean;
  readonly providerRequestId: string | null;
  readonly rawResponseText: string | null;
  /** The structured document only. Never reasoning, never a transcript. */
  readonly contentText: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /**
   * The charge the provider itself reported, when it reports one. `null` for
   * every provider that bills out of band — which is most of them, and why the
   * priced-snapshot mode exists.
   */
  readonly monetaryCostMicros?: number | null;
  readonly finishReason: string | null;
  readonly failure: AgenticProviderFailure | null;
}

/** What an adapter needs in order to re-read one charge from its provider. */
export interface AgenticProviderReconciliationRequest {
  readonly binding: AgenticProviderBinding;
  /** The provider's own record id for the charge, from the invocation result. */
  readonly providerRequestId: string;
  /** What this fabric durably recorded, so the adapter can compute the delta. */
  readonly recordedCostMicros: number | null;
  /** Per-lookup deadline. Not the budget for the whole bounded poll. */
  readonly timeoutMs: number;
  /**
   * Hard ceiling on how many lookups this request may issue. Always ≥ 1, and
   * always finite: the caller decides how long the fabric is willing to wait for
   * a provider's bookkeeping, and the adapter may not decide to wait longer.
   */
  readonly maxAttempts: number;
  /** First backoff step; the adapter doubles it up to its own ceiling. */
  readonly retryDelayMs: number;
  /**
   * How the adapter waits between polls. Injected so a test can prove the
   * *sequence* of lookups without spending the wall-clock time they imply.
   */
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly signal: AbortSignal;
}

export interface AgenticProviderAdapter {
  readonly adapterId: string;
  invoke(dispatch: AgenticProviderDispatch): Promise<AgenticProviderRawResult>;
  /**
   * Independently re-reads what the provider actually charged.
   *
   * Optional, because most providers expose no such endpoint — and a binding
   * whose adapter cannot reconcile is not thereby broken, it is simply
   * `unavailable` rather than `matched`. It must be a **read**: nothing here may
   * cause a second charge.
   */
  reconcile?(request: AgenticProviderReconciliationRequest): Promise<AgenticProviderReconciliation>;
}

/**
 * Durable memory of provider invocations.
 *
 * Separate from the node record store because it answers a strictly earlier
 * question: the node store knows "did this node finish", this store knows "did
 * this provider get called". Between those two facts sits the interruption
 * window a reconcile has to resolve without spending money.
 */
export interface AgenticProviderUsageStore {
  read(providerCallKey: string): AgenticProviderUsageRecord | null;
  record(usage: AgenticProviderUsageRecord): void;
  listForNode(idempotencyKey: string): readonly AgenticProviderUsageRecord[];
  /**
   * Attaches billing evidence to an already-durable charge.
   *
   * Must never create a row. Reconciliation describes a charge that is already
   * recorded; a reconciliation without a charge would be evidence for nothing.
   */
  recordReconciliation(
    providerCallKey: string,
    reconciliation: AgenticProviderReconciliation,
  ): void;
}

export function createInMemoryAgenticProviderUsageStore(): AgenticProviderUsageStore {
  const records = new Map<string, AgenticProviderUsageRecord>();
  return {
    read: (providerCallKey) => records.get(providerCallKey) ?? null,
    record: (usage) => {
      records.set(usage.providerCallKey, usage);
    },
    listForNode: (idempotencyKey) =>
      [...records.values()]
        .filter((record) => record.idempotencyKey === idempotencyKey)
        .sort((left, right) => (left.providerCallKey < right.providerCallKey ? -1 : 1)),
    recordReconciliation: (providerCallKey, reconciliation) => {
      const existing = records.get(providerCallKey);
      if (!existing) return;
      records.set(providerCallKey, { ...existing, reconciliation });
    },
  };
}

export interface GovernedModelInvocationOptions {
  readonly registry: AgenticProviderBindingRegistry;
  readonly adapters: ReadonlyMap<string, AgenticProviderAdapter>;
  readonly usageStore: AgenticProviderUsageStore;
  readonly clock?: TemporalClock;
  /**
   * Interruption boundary for recovery proofs. Throwing from `after_provider_recorded`
   * aborts once the provider outcome is durable but before the worker can use it —
   * the exact state a reconcile must be able to resolve for free.
   */
  readonly failureInjector?: (
    boundary: 'before_provider_dispatch' | 'after_provider_recorded',
    context: { readonly bindingId: string; readonly providerCallKey: string },
  ) => void;
  /**
   * How billing lookups wait between polls. Injected only so tests can prove the
   * poll sequence without sleeping; production leaves it unset.
   */
  readonly reconciliationWait?: (milliseconds: number) => Promise<void>;
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

// ---------------------------------------------------------------------------
// Hashing and prompt assembly
// ---------------------------------------------------------------------------

function digest(domain: string, payload: string): string {
  return createHash('sha256').update(domain).update(' ').update(payload).digest('hex');
}

/**
 * Stable key for one provider invocation.
 *
 * Bound to the node execution identity *and* the binding, so re-running the same
 * node against the same binding is recognized as the same call — while a
 * declared fallback to a different binding is correctly a different one.
 */
export function createProviderCallKey(idempotencyKey: string, bindingId: string): string {
  return `${idempotencyKey}::${bindingId}`;
}

/**
 * The exact bytes a model is shown, assembled deterministically.
 *
 * Only admitted context reaches this string. Each item is fenced and labelled
 * with the id the model must cite, so "cite your evidence" is answerable from
 * the prompt alone rather than from anything the model already believed.
 */
export function composeAgenticModelPrompt(request: AgenticGovernedModelRequest): {
  readonly systemInstruction: string;
  readonly userInput: string;
} {
  const lines: string[] = [];
  lines.push('# Admitted evidence');
  lines.push('');
  lines.push(
    'Every claim you make must cite at least one CONTEXT_ID below in its evidenceRefs. '
    + 'You may not cite any identifier that does not appear here.',
  );
  lines.push('');
  for (const item of request.admittedContext.slice(0, AGENTIC_MODEL_PROVIDER_LIMITS.maxAdmittedContextItems)) {
    lines.push(`## CONTEXT_ID: ${item.contextItemId}`);
    lines.push(`source_type: ${item.sourceType}`);
    lines.push(`source_identity: ${item.sourceIdentity}`);
    lines.push(`scope: ${item.scope}`);
    lines.push('---');
    lines.push(item.content.slice(0, AGENTIC_MODEL_PROVIDER_LIMITS.maxContextItemChars));
    lines.push('---');
    lines.push('');
  }
  lines.push('# Task');
  lines.push('');
  lines.push(request.taskStatement);
  return {
    systemInstruction: request.systemInstruction.slice(0, AGENTIC_MODEL_PROVIDER_LIMITS.maxInstructionChars),
    userInput: lines.join('\n'),
  };
}

function createRequestHash(
  request: AgenticGovernedModelRequest,
  binding: AgenticProviderBinding,
  prompt: { systemInstruction: string; userInput: string },
): string {
  return digest(PROVIDER_REQUEST_HASH_DOMAIN, canonicalizeAgenticJson({
    missionId: request.missionId,
    planId: request.planId,
    nodeId: request.nodeId,
    capabilityId: request.capabilityId,
    bindingId: binding.bindingId,
    providerName: binding.providerName,
    modelId: binding.modelId,
    structuredOutputMode: binding.structuredOutputMode,
    systemInstruction: prompt.systemInstruction,
    userInput: prompt.userInput,
    outputSchema: canonicalizeAgenticSchema(request.outputSchema),
    maxOutputTokens: request.maxOutputTokens,
  }));
}

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

interface CostResolution {
  readonly monetaryCostMicros: number | null;
  readonly source: AgenticMonetaryCostSource;
  readonly unavailableReason: string | null;
  readonly pricingRevision: string | null;
}

/**
 * Turns measured tokens into a monetary cost, or into an honest `null`.
 *
 * There is no branch that invents a price. When the binding cannot be priced the
 * answer is `null` plus the reason, and every consumer downstream is required to
 * carry that `null` rather than coerce it to zero.
 */
export function resolveProviderCost(
  binding: AgenticProviderBinding,
  usage: { readonly inputTokens: number | null; readonly outputTokens: number | null },
  providerReportedMicros: number | null,
): CostResolution {
  const { pricing } = binding;
  if (pricing.costMode === 'provider_reported') {
    return providerReportedMicros === null
      ? {
        monetaryCostMicros: null,
        source: 'not_measured',
        unavailableReason: 'The provider declares reported billing but returned no charge for this call.',
        pricingRevision: null,
      }
      : {
        monetaryCostMicros: providerReportedMicros,
        source: 'provider_reported',
        unavailableReason: null,
        pricingRevision: null,
      };
  }
  if (pricing.costMode === 'unpriced_local_compute') {
    return {
      monetaryCostMicros: null,
      source: 'unpriced_local_compute',
      unavailableReason: pricing.unpricedReason,
      pricingRevision: null,
    };
  }
  if (usage.inputTokens === null || usage.outputTokens === null) {
    return {
      monetaryCostMicros: null,
      source: 'not_measured',
      unavailableReason: 'Token usage was not reported, so a priced cost cannot be derived.',
      pricingRevision: pricing.pricingRevision,
    };
  }
  const inputRate = pricing.inputMicrosPerMillionTokens ?? 0;
  const outputRate = pricing.outputMicrosPerMillionTokens ?? 0;
  // Rounded up: under-reporting a charge against a ceiling is the one direction
  // that could let a breach pass unnoticed.
  const micros = Math.ceil(
    (usage.inputTokens * inputRate + usage.outputTokens * outputRate) / 1_000_000,
  );
  return {
    monetaryCostMicros: micros,
    source: 'local_price_snapshot',
    unavailableReason: null,
    pricingRevision: pricing.pricingRevision,
  };
}

/**
 * When, if ever, a monetary ceiling can be enforced against this binding.
 *
 * The three modes genuinely differ, and collapsing them would mean claiming
 * enforcement that is not happening:
 *
 *   - a versioned price snapshot can be evaluated **before** dispatch, because
 *     the worst case is a function of bounds this fabric already fixed;
 *   - a provider-reported charge can only be evaluated **after** the call, since
 *     the number does not exist until the provider states it;
 *   - unpriced local compute can never be evaluated at all, so a ceiling against
 *     it is refused rather than silently ignored.
 */
export type AgenticCostEnforcement = 'pre_and_post' | 'post_only' | 'unenforceable';

export function costEnforcementFor(binding: AgenticProviderBinding): AgenticCostEnforcement {
  switch (binding.pricing.costMode) {
    case 'local_price_snapshot':
      return 'pre_and_post';
    case 'provider_reported':
      return 'post_only';
    case 'unpriced_local_compute':
      return 'unenforceable';
  }
}

/**
 * The largest charge this binding could produce inside the declared token bounds.
 *
 * Evaluated *before* dispatch so an insufficient ceiling costs nothing. Only
 * meaningful where a price snapshot exists; `null` everywhere else.
 */
function worstCaseCostMicros(
  binding: AgenticProviderBinding,
  maxInputTokens: number,
  maxOutputTokens: number,
): number | null {
  const { pricing } = binding;
  if (pricing.costMode !== 'local_price_snapshot') return null;
  return Math.ceil(
    (maxInputTokens * (pricing.inputMicrosPerMillionTokens ?? 0)
      + maxOutputTokens * (pricing.outputMicrosPerMillionTokens ?? 0)) / 1_000_000,
  );
}

// ---------------------------------------------------------------------------
// Governed invocation
// ---------------------------------------------------------------------------

function failure(
  kind: AgenticProviderFailureKind,
  code: string,
  message: string,
  outcomeUnknown = false,
): AgenticProviderFailure {
  return { kind, code, message: redactText(message), outcomeUnknown };
}

/** Failures a declared fallback is permitted to answer. */
function fallbackEligible(
  kind: AgenticProviderFailureKind,
  binding: AgenticProviderBinding,
): boolean {
  if (kind === 'provider_unavailable' || kind === 'provider_error') return true;
  if (kind === 'provider_rate_limited') return binding.retryPolicy.fallbackOnRateLimit;
  return false;
}

/**
 * Executes one governed model invocation, including its declared fallback chain.
 *
 * Never throws for a provider outcome. Every refusal, breach, and failure is a
 * typed result the caller can persist, because a plan authority that receives an
 * exception has nothing durable to write down.
 */
export async function invokeGovernedModel(
  request: AgenticGovernedModelRequest,
  options: GovernedModelInvocationOptions,
): Promise<AgenticGovernedModelOutcome> {
  const clock = options.clock ?? new SystemTemporalClock();
  const usage: AgenticProviderUsageRecord[] = [];
  const deadlineMs = Date.parse(request.deadlineAt);

  let bindingId: string | null = request.bindingId;
  let fallbackFrom: string | null = null;
  let depth = 0;

  while (bindingId !== null) {
    if (depth > AGENTIC_MODEL_PROVIDER_LIMITS.maxFallbackDepth) {
      return {
        ok: false,
        structuredOutput: null,
        usage,
        failure: failure(
          'binding_unavailable',
          'AGENTIC_PROVIDER_FALLBACK_EXHAUSTED',
          'The declared fallback chain exceeded its permitted depth.',
        ),
        reconciliationRequired: false,
      };
    }

    const attempt = await invokeOneBinding(
      request,
      bindingId,
      fallbackFrom,
      depth === 0 ? 'not_required' : 'fallback_used',
      options,
      clock,
      deadlineMs,
    );

    // The charge is already durable. Independent billing evidence is sought now,
    // and whatever comes back — including nothing — is attached to the row rather
    // than allowed to affect the execution outcome.
    //
    // Crucially this runs for a **charged** call, not merely a successful one.
    // Provider invocation and document acceptance are two different facts: a
    // model that returns malformed JSON was still paid, and money that is
    // recorded but never verified is exactly the accounting gap this seam exists
    // to close. Gating reconciliation on `ok` would leave every failed-but-billed
    // call permanently unreconciled while its record claimed reconciliation was
    // "not attempted", as though none had ever been applicable.
    let settled = attempt.usage;
    if (settled && attempt.reconcilable === true) {
      const binding = options.registry.resolve(bindingId);
      const adapter = binding ? options.adapters.get(binding.adapterId) : undefined;
      if (binding && adapter) {
        const reconciliation = await attachReconciliation(settled, binding, adapter, options, clock);
        settled = { ...settled, reconciliation };
      }
    }
    if (settled) usage.push(settled);

    if (attempt.ok) {
      return { ok: true, structuredOutput: attempt.structuredOutput, usage, failure: null, reconciliationRequired: false };
    }

    const attemptFailure = attempt.failure;
    /* c8 ignore next -- unreachable: a non-ok attempt always carries a failure. */
    if (!attemptFailure) break;

    // An unknown outcome ends the chain immediately. Falling back here would
    // create a second charge for work that may already have been performed and
    // paid for, which is the exact duplicate this fabric exists to prevent.
    if (attemptFailure.outcomeUnknown) {
      return { ok: false, structuredOutput: null, usage, failure: attemptFailure, reconciliationRequired: true };
    }

    const binding = options.registry.resolve(bindingId);
    const next = binding?.fallbackBindingId ?? null;
    if (!binding || next === null || !fallbackEligible(attemptFailure.kind, binding)) {
      return { ok: false, structuredOutput: null, usage, failure: attemptFailure, reconciliationRequired: false };
    }
    fallbackFrom = bindingId;
    bindingId = next;
    depth += 1;
  }

  /* c8 ignore next 8 -- unreachable: every loop exit above returns. */
  return {
    ok: false,
    structuredOutput: null,
    usage,
    failure: failure('binding_unavailable', 'AGENTIC_PROVIDER_FALLBACK_EXHAUSTED', 'No eligible provider binding remained.'),
    reconciliationRequired: false,
  };
}

interface OneBindingAttempt {
  readonly ok: boolean;
  readonly structuredOutput: JsonValue | null;
  readonly usage: AgenticProviderUsageRecord | null;
  readonly failure: AgenticProviderFailure | null;
  /** True when a real charge exists that independent evidence could confirm. */
  readonly reconcilable?: boolean;
}

/**
 * Re-reads one charge from the provider that issued it, and attaches the result.
 *
 * Runs only after the charge is already durable, and only for a billed call.
 * Every failure mode collapses to `unavailable` rather than throwing: failing to
 * *confirm* a charge is not the same as failing to *record* one, and treating it
 * as an execution failure would turn a bookkeeping gap into a mission failure.
 */
async function attachReconciliation(
  record: AgenticProviderUsageRecord,
  binding: AgenticProviderBinding,
  adapter: AgenticProviderAdapter,
  options: GovernedModelInvocationOptions,
  clock: TemporalClock,
  maxAttempts?: number,
): Promise<AgenticProviderReconciliation> {
  if (!adapter.reconcile || record.providerRequestId === null) {
    const reconciliation: AgenticProviderReconciliation = {
      ...AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
      verdict: 'unavailable',
      detail: adapter.reconcile
        ? 'The provider returned no record id, so its charge cannot be independently re-read.'
        : `Adapter "${adapter.adapterId}" exposes no billing reconciliation endpoint.`,
      checkedAt: clock.nowInstant().toISOString(),
    };
    options.usageStore.recordReconciliation(record.providerCallKey, reconciliation);
    return reconciliation;
  }

  const controller = new AbortController();
  let reconciliation: AgenticProviderReconciliation;
  try {
    reconciliation = await adapter.reconcile({
      binding,
      providerRequestId: record.providerRequestId,
      recordedCostMicros: record.monetaryCostMicros,
      timeoutMs: Math.min(binding.timeoutMs, 30_000),
      maxAttempts: maxAttempts ?? AGENTIC_RECONCILIATION_INLINE_MAX_ATTEMPTS,
      retryDelayMs: AGENTIC_RECONCILIATION_RETRY_BASE_MS,
      wait: options.reconciliationWait ?? defaultWait,
      signal: controller.signal,
    });
  } catch (error) {
    reconciliation = {
      ...AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
      verdict: 'unavailable',
      detail: redactText(
        `Billing evidence could not be retrieved: ${error instanceof Error ? error.message : String(error)}`,
      ),
      checkedAt: clock.nowInstant().toISOString(),
    };
  }
  options.usageStore.recordReconciliation(record.providerCallKey, reconciliation);
  return reconciliation;
}

// ---------------------------------------------------------------------------
// Standalone billing reconciliation
// ---------------------------------------------------------------------------

/** What became of one charge's attempt to be independently confirmed. */
export interface AgenticBillingReconciliationOutcome {
  readonly providerCallKey: string;
  readonly missionId: string;
  readonly nodeId: string;
  readonly bindingId: string;
  readonly providerName: string;
  readonly modelId: string;
  /** The provider's own record id — the key the billing lookup is made by. */
  readonly providerRequestId: string | null;
  readonly recordedCostMicros: number | null;
  readonly reconciliation: AgenticProviderReconciliation;
  /**
   * True when this charge already carried a settled verdict and was therefore
   * not looked up again. Restarting the pass re-reads only what is still open.
   */
  readonly alreadySettled: boolean;
}

export interface AgenticBillingReconciliationSummary {
  /** Billed charges examined. Unbilled calls are not charges and are excluded. */
  readonly chargesConsidered: number;
  readonly chargesConfirmed: number;
  readonly chargesUnconfirmed: number;
  /** Total provider lookups issued by this pass. The bounded-polling evidence. */
  readonly lookupAttempts: number;
  /**
   * Always `0`, and structurally so rather than by assertion: this pass reaches
   * `adapter.reconcile` and nothing else. There is no code path from here to an
   * inference request, which is why re-running it cannot cost money.
   */
  readonly inferenceCallsIssued: 0;
  readonly verdict: AgenticReconciliationVerdict | 'mixed';
  readonly outcomes: readonly AgenticBillingReconciliationOutcome[];
}

export interface ReconcileRecordedChargesOptions {
  readonly registry: AgenticProviderBindingRegistry;
  readonly adapters: ReadonlyMap<string, AgenticProviderAdapter>;
  readonly usageStore: AgenticProviderUsageStore;
  readonly clock?: TemporalClock;
  /** Bounded polling ceiling per charge. Defaults to the standalone budget. */
  readonly maxAttempts?: number;
  readonly wait?: (milliseconds: number) => Promise<void>;
}

/**
 * Re-reads already-recorded charges from the providers that issued them.
 *
 * This exists because the inline attempt runs milliseconds after the provider
 * answers, and a provider's billing record is written *after* the completion
 * returns. The first live billed run lost both its verdicts to exactly that
 * race: two real charges, two generation ids, two `HTTP 404`s three milliseconds
 * later, and no way to ever ask again — a mission replay is refused at
 * `AGENTIC_PROVIDER_ALREADY_INVOKED` long before reconciliation is reachable.
 *
 * So confirmation had to become something that can happen *later*, driven from
 * durable state alone. The generation id was already durable; what was missing
 * was a reader for it.
 *
 * Three properties make re-running this safe at any time:
 *
 *   - **It cannot spend money.** The only adapter method in scope is
 *     `reconcile`. No branch reaches `invoke`, so no restart, retry, or repeated
 *     invocation of this pass can produce a second charge.
 *   - **It is monotone.** A charge whose verdict is already settled — `matched`
 *     *or* `mismatched` — is not looked up again. A mismatch is a real financial
 *     disagreement, and polling until it agrees would erase the one signal worth
 *     escalating.
 *   - **It fails closed.** A charge that cannot be confirmed stays
 *     `unavailable`, and the summary verdict says so. Nothing here upgrades an
 *     unconfirmed charge on the strength of what CHANTER itself recorded.
 */
export async function reconcileRecordedCharges(
  records: readonly AgenticProviderUsageRecord[],
  options: ReconcileRecordedChargesOptions,
): Promise<AgenticBillingReconciliationSummary> {
  const clock = options.clock ?? new SystemTemporalClock();
  const wait = options.wait ?? defaultWait;
  const maxAttempts = Math.max(1, options.maxAttempts ?? AGENTIC_RECONCILIATION_STANDALONE_MAX_ATTEMPTS);

  // A charge is a row that cost money. An unbilled local call has nothing to
  // reconcile, and counting it would dilute the confirmed-charge ratio with
  // rows that were never at stake.
  const charges = records.filter((record) => record.monetaryCostMicros !== null);
  const outcomes: AgenticBillingReconciliationOutcome[] = [];
  let lookupAttempts = 0;

  for (const record of charges) {
    const settled = record.reconciliation.verdict === 'matched'
      || record.reconciliation.verdict === 'mismatched';
    if (settled) {
      outcomes.push({
        providerCallKey: record.providerCallKey,
        missionId: record.missionId,
        nodeId: record.nodeId,
        bindingId: record.bindingId,
        providerName: record.providerName,
        modelId: record.modelId,
        providerRequestId: record.providerRequestId,
        recordedCostMicros: record.monetaryCostMicros,
        reconciliation: record.reconciliation,
        alreadySettled: true,
      });
      continue;
    }

    const binding = options.registry.resolve(record.bindingId);
    const adapter = binding ? options.adapters.get(binding.adapterId) : undefined;
    let reconciliation: AgenticProviderReconciliation;

    if (!binding || !adapter) {
      // The binding or its transport is gone. That is a genuine inability to
      // obtain evidence, not a reason to assume the charge was fine.
      reconciliation = {
        ...AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
        verdict: 'unavailable',
        detail: binding
          ? `No transport is registered for adapter "${binding.adapterId}", so the charge cannot be re-read.`
          : `Binding "${record.bindingId}" is no longer registered, so the charge cannot be re-read.`,
        checkedAt: clock.nowInstant().toISOString(),
      };
      options.usageStore.recordReconciliation(record.providerCallKey, reconciliation);
    } else {
      reconciliation = await attachReconciliation(
        record,
        binding,
        adapter,
        {
          registry: options.registry,
          adapters: options.adapters,
          usageStore: options.usageStore,
          ...(options.clock ? { clock: options.clock } : {}),
          reconciliationWait: wait,
        },
        clock,
        maxAttempts,
      );
    }

    lookupAttempts += reconciliation.attempts;
    outcomes.push({
      providerCallKey: record.providerCallKey,
      missionId: record.missionId,
      nodeId: record.nodeId,
      bindingId: record.bindingId,
      providerName: record.providerName,
      modelId: record.modelId,
      providerRequestId: record.providerRequestId,
      recordedCostMicros: record.monetaryCostMicros,
      reconciliation,
      alreadySettled: false,
    });
  }

  const verdicts = new Set(outcomes.map((outcome) => outcome.reconciliation.verdict));
  return {
    chargesConsidered: outcomes.length,
    chargesConfirmed: outcomes.filter((outcome) => outcome.reconciliation.verdict === 'matched').length,
    chargesUnconfirmed: outcomes.filter((outcome) => outcome.reconciliation.verdict !== 'matched').length,
    lookupAttempts,
    inferenceCallsIssued: 0,
    // `mixed` is reported honestly when charges disagree. Collapsing it to the
    // majority verdict would hide the only charge worth investigating.
    verdict: outcomes.length === 0
      ? 'not_attempted'
      : verdicts.size === 1
        ? ([...verdicts][0] as AgenticReconciliationVerdict)
        : 'mixed',
    outcomes,
  };
}

async function invokeOneBinding(
  request: AgenticGovernedModelRequest,
  bindingId: string,
  fallbackFrom: string | null,
  fallbackDecision: AgenticProviderFallbackDecision,
  options: GovernedModelInvocationOptions,
  clock: TemporalClock,
  deadlineMs: number,
): Promise<OneBindingAttempt> {
  const providerCallKey = createProviderCallKey(request.idempotencyKey, bindingId);

  // -- Durable replay. Checked first, before any bound, because a call that
  // already happened must never happen again regardless of what changed since.
  const recorded = options.usageStore.read(providerCallKey);
  if (recorded) {
    if (recorded.typedError === null) {
      // The provider already answered under this identity, and only its hashes
      // survive — the accepted document lives on the caller's node record. So
      // this is not a failure of the provider, it is a statement that the answer
      // exists elsewhere and must be replayed rather than re-purchased.
      // `outcomeUnknown` forces reconciliation and forbids both retry and
      // fallback, which is exactly the required treatment: the call is known to
      // have happened, and nothing here may cause it to happen again.
      return {
        ok: false,
        structuredOutput: null,
        usage: null,
        failure: failure(
          'provider_error',
          'AGENTIC_PROVIDER_ALREADY_INVOKED',
          `A provider result is already durably recorded for ${providerCallKey}; it must be replayed from the durable record, never re-requested.`,
          true,
        ),
      };
    }
    // A previously recorded failure is replayed, not re-attempted. Re-attempting
    // would turn one durable refusal into an unbounded number of them.
    return { ok: false, structuredOutput: null, usage: null, failure: recorded.typedError };
  }

  const binding = options.registry.resolve(bindingId);
  if (!binding) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'binding_unavailable',
        'AGENTIC_PROVIDER_BINDING_UNREGISTERED',
        `Provider binding "${bindingId}" is not in the reviewed registry.`,
      ),
    };
  }
  if (!binding.enabled) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'binding_unavailable',
        'AGENTIC_PROVIDER_BINDING_DISABLED',
        `Provider binding "${bindingId}" is registered but disabled.`,
      ),
    };
  }
  const adapter = options.adapters.get(binding.adapterId);
  if (!adapter) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'binding_unavailable',
        'AGENTIC_PROVIDER_ADAPTER_UNAVAILABLE',
        `No adapter is wired for "${binding.adapterId}".`,
      ),
    };
  }

  // -- Pre-call bounds. Every one of these refuses *before* dispatch, so a
  // refusal is free: the provider call count stays zero and no charge exists.
  const maxOutputTokens = Math.min(request.maxOutputTokens, binding.maxOutputTokens);
  if (request.maxInputTokens > binding.maxContextTokens) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'budget_violation',
        'AGENTIC_PROVIDER_INPUT_BOUND_EXCEEDS_BINDING',
        `The node permits ${request.maxInputTokens} input tokens, beyond this binding's ${binding.maxContextTokens}.`,
      ),
    };
  }
  if (request.maxCostMicros !== null) {
    const enforcement = costEnforcementFor(binding);
    if (enforcement === 'unenforceable') {
      // A ceiling nobody can evaluate is not a ceiling. Refusing is the only
      // honest answer; silently proceeding would report enforcement that is not
      // happening.
      return {
        ok: false,
        structuredOutput: null,
        usage: null,
        failure: failure(
          'cost_ceiling_unenforceable',
          'AGENTIC_PROVIDER_COST_CEILING_UNENFORCEABLE',
          `Binding "${bindingId}" reports cost as ${binding.pricing.costMode}, so a maxCostMicros ceiling cannot be enforced.`,
        ),
      };
    }
    const worstCase = worstCaseCostMicros(binding, request.maxInputTokens, maxOutputTokens);
    if (worstCase !== null && worstCase > request.maxCostMicros) {
      return {
        ok: false,
        structuredOutput: null,
        usage: null,
        failure: failure(
          'budget_violation',
          'AGENTIC_PROVIDER_COST_CEILING_INSUFFICIENT',
          `This call could cost up to ${worstCase} micros, above the node ceiling of ${request.maxCostMicros}.`,
        ),
      };
    }
  }

  const prompt = composeAgenticModelPrompt(request);
  const promptChars = prompt.systemInstruction.length + prompt.userInput.length;
  const promptCharCeiling = request.maxInputTokens * AGENTIC_MODEL_PROVIDER_LIMITS.charsPerInputTokenBound;
  if (promptChars > promptCharCeiling) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'budget_violation',
        'AGENTIC_PROVIDER_PROMPT_TOO_LARGE',
        `The assembled prompt is ${promptChars} characters, beyond the ${promptCharCeiling} permitted by this node's input bound.`,
      ),
    };
  }

  const remainingMs = deadlineMs - clock.nowInstant().getTime();
  if (remainingMs <= 0) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'provider_timeout',
        'AGENTIC_PROVIDER_DEADLINE_ELAPSED',
        'The node deadline elapsed before a provider call was dispatched.',
      ),
    };
  }
  if (request.signal?.aborted === true) {
    return {
      ok: false,
      structuredOutput: null,
      usage: null,
      failure: failure(
        'provider_cancelled',
        'AGENTIC_PROVIDER_CANCELLED_BEFORE_DISPATCH',
        'Execution was cancelled before any provider call was dispatched.',
      ),
    };
  }

  const requestHash = createRequestHash(request, binding, prompt);
  // A fallback inherits the original deadline rather than restarting one. That
  // is what stops a fallback chain from quietly buying itself more time than the
  // node was ever granted.
  const timeoutMs = Math.min(binding.timeoutMs, remainingMs);
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  request.signal?.addEventListener('abort', abort, { once: true });

  options.failureInjector?.('before_provider_dispatch', { bindingId, providerCallKey });

  const startedMs = clock.monotonicNowMs();
  let raw: AgenticProviderRawResult;
  try {
    raw = await adapter.invoke({
      binding,
      systemInstruction: prompt.systemInstruction,
      userInput: prompt.userInput,
      jsonSchema: agenticSchemaToJsonSchema(request.outputSchema),
      maxOutputTokens,
      timeoutMs,
      signal: controller.signal,
    });
  } catch (error) {
    // An adapter that throws leaves the outcome unknown by definition: the
    // request may well have reached the provider before the throw.
    raw = {
      ok: false,
      providerRequestId: null,
      rawResponseText: null,
      contentText: null,
      inputTokens: null,
      outputTokens: null,
      finishReason: null,
      failure: failure(
        'provider_timeout',
        'AGENTIC_PROVIDER_TRANSPORT_THREW',
        error instanceof Error ? error.message : String(error),
        true,
      ),
    };
  } finally {
    request.signal?.removeEventListener('abort', abort);
  }
  const latencyMs = Math.round(clock.monotonicNowMs() - startedMs);

  const rawResponseHash = raw.rawResponseText === null
    ? null
    : digest(PROVIDER_RAW_RESPONSE_HASH_DOMAIN, raw.rawResponseText);

  const commit = (fields: {
    structuredOutput: JsonValue | null;
    responseHash: string | null;
    typedError: AgenticProviderFailure | null;
    citations: readonly string[];
  }): OneBindingAttempt => {
    const cost = resolveProviderCost(
      binding,
      { inputTokens: raw.inputTokens, outputTokens: raw.outputTokens },
      raw.monetaryCostMicros ?? null,
    );
    const totalTokens = raw.inputTokens === null || raw.outputTokens === null
      ? null
      : raw.inputTokens + raw.outputTokens;
    const record: AgenticProviderUsageRecord = {
      schemaVersion: AGENTIC_MODEL_PROVIDER_CONTRACT_VERSION,
      providerCallKey,
      missionId: request.missionId,
      planId: request.planId,
      nodeId: request.nodeId,
      idempotencyKey: request.idempotencyKey,
      capabilityId: request.capabilityId,
      bindingId: binding.bindingId,
      providerName: binding.providerName,
      modelId: binding.modelId,
      mode: binding.mode,
      attempt: request.attempt,
      providerRequestId: raw.providerRequestId,
      requestHash,
      rawResponseHash,
      responseHash: fields.responseHash,
      inputTokens: raw.inputTokens,
      outputTokens: raw.outputTokens,
      totalTokens,
      monetaryCostMicros: cost.monetaryCostMicros,
      monetaryCostSource: cost.source,
      monetaryCostUnavailableReason: cost.unavailableReason,
      pricingRevision: cost.pricingRevision,
      latencyMs,
      finishReason: raw.finishReason,
      typedError: fields.typedError,
      fallbackDecision,
      fallbackFromBindingId: fallbackFrom,
      evidenceReferencesCited: fields.citations,
      reconciliation: AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
      recordedAt: clock.nowInstant().toISOString(),
    };
    // Durable before the worker can act on it. This ordering is the reason a
    // crash between here and the node commit costs nothing to recover from.
    options.usageStore.record(record);
    options.failureInjector?.('after_provider_recorded', { bindingId, providerCallKey });
    return {
      ok: fields.typedError === null,
      structuredOutput: fields.structuredOutput,
      usage: record,
      failure: fields.typedError,
      // A charge exists, so evidence for it can and must be sought — regardless
      // of whether the document that charge bought was acceptable.
      reconcilable: record.monetaryCostMicros !== null,
    };
  };

  if (!raw.ok || raw.contentText === null) {
    return commit({
      structuredOutput: null,
      responseHash: null,
      typedError: raw.failure
        ?? failure('provider_error', 'AGENTIC_PROVIDER_FAILED', 'The provider adapter reported failure without a typed error.'),
      citations: [],
    });
  }

  // -- Post-call bounds. Measured usage, never inferred.
  if (raw.inputTokens === null || raw.outputTokens === null) {
    return commit({
      structuredOutput: null,
      responseHash: null,
      typedError: failure(
        'usage_not_reported',
        'AGENTIC_PROVIDER_USAGE_NOT_REPORTED',
        'The provider returned no token usage, so this call cannot be measured or bounded.',
      ),
      citations: [],
    });
  }
  const totalTokens = raw.inputTokens + raw.outputTokens;
  const breach = raw.inputTokens > request.maxInputTokens
    ? `input tokens ${raw.inputTokens} exceeded the node bound of ${request.maxInputTokens}`
    : raw.outputTokens > maxOutputTokens
      ? `output tokens ${raw.outputTokens} exceeded the node bound of ${maxOutputTokens}`
      : totalTokens > request.maxTotalTokens
        ? `total tokens ${totalTokens} exceeded the node bound of ${request.maxTotalTokens}`
        : null;
  if (breach !== null) {
    // The breach is recorded with its real usage and the node fails. There is
    // deliberately no second call: a bound that triggers a retry is a bound that
    // doubles the spend it was meant to cap.
    return commit({
      structuredOutput: null,
      responseHash: null,
      typedError: failure('budget_violation', 'AGENTIC_PROVIDER_TOKEN_BOUND_EXCEEDED', `Measured ${breach}.`),
      citations: [],
    });
  }
  const measuredCost = resolveProviderCost(
    binding,
    { inputTokens: raw.inputTokens, outputTokens: raw.outputTokens },
    raw.monetaryCostMicros ?? null,
  );
  if (request.maxCostMicros !== null
    && measuredCost.monetaryCostMicros !== null
    && measuredCost.monetaryCostMicros > request.maxCostMicros) {
    return commit({
      structuredOutput: null,
      responseHash: null,
      typedError: failure(
        'budget_violation',
        'AGENTIC_PROVIDER_COST_CEILING_EXCEEDED',
        `Measured cost ${measuredCost.monetaryCostMicros} micros exceeded the node ceiling of ${request.maxCostMicros}.`,
      ),
      citations: [],
    });
  }

  // -- Structured output. Parsed and validated against the node's closed schema.
  // A provider's constrained decoding is an optimization, never the guarantee.
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(raw.contentText) as JsonValue;
  } catch (error) {
    return commit({
      structuredOutput: null,
      responseHash: null,
      typedError: failure(
        'malformed_structured_output',
        'AGENTIC_PROVIDER_OUTPUT_NOT_JSON',
        `The provider returned text that is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      ),
      citations: [],
    });
  }
  const validation = validateAgenticOutput(parsed, request.outputSchema);
  if (!validation.ok) {
    const first = validation.issues[0];
    return commit({
      structuredOutput: null,
      responseHash: null,
      typedError: failure(
        'malformed_structured_output',
        'AGENTIC_PROVIDER_OUTPUT_SCHEMA_VIOLATION',
        `The provider document violates the node output schema at ${first?.path ?? '$'}: ${first?.message ?? 'unknown issue'}`,
      ),
      citations: [],
    });
  }

  return commit({
    structuredOutput: parsed,
    responseHash: digest(PROVIDER_RESPONSE_HASH_DOMAIN, canonicalizeAgenticJson(parsed)),
    typedError: null,
    citations: collectCitations(parsed),
  });
}

/**
 * Every `evidenceRefs` string anywhere in the accepted document.
 *
 * Recorded verbatim, including references the context compiler never admitted —
 * the record is of what the model *claimed*, and hiding an unsupported citation
 * here would remove the very thing the independent verifier exists to catch.
 */
export function collectCitations(value: JsonValue, found: string[] = []): readonly string[] {
  if (Array.isArray(value)) {
    for (const entry of value) collectCitations(entry as JsonValue, found);
    return found;
  }
  if (value === null || typeof value !== 'object') return found;
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'evidenceRefs' && Array.isArray(entry)) {
      for (const reference of entry) {
        if (typeof reference === 'string') found.push(reference);
      }
      continue;
    }
    collectCitations(entry as JsonValue, found);
  }
  return found;
}
