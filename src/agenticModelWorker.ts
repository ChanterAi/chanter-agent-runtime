/**
 * CHANTER Agent Runtime — the model worker.
 *
 * Adapts `invokeGovernedModel` to the existing `AgenticNodeWorker` boundary, so
 * a provider-backed node is executed by exactly the same `executeAgenticNode`
 * path as a deterministic one — same claim, same durable record, same schema
 * validation, same evidence policy, same tool allowlist. A model node is not a
 * special case in the fabric; it is an ordinary node whose worker happens to be
 * probabilistic.
 *
 * That symmetry is the point. Every safety property the fabric already proved
 * for deterministic workers — one durable claim, one worker record, no duplicate
 * invocation across reconcile and replay — applies here without being restated,
 * and the only genuinely new obligations are the ones a provider introduces:
 * measured usage, an enforceable ceiling, and a deterministic answer to "was I
 * charged?".
 *
 * ## Token bounds without a new budget field
 *
 * The node owns a total (`budget.maxTokens`); the reviewed binding owns its own
 * output ceiling. The input bound is therefore *derived*, not declared:
 *
 *     maxInputTokens = maxTotalTokens - maxOutputTokens
 *
 * which reads as "you may spend N tokens in total, and this binding will never
 * emit more than M of them, so your prompt may not exceed N − M". A node whose
 * total cannot even cover the binding's output ceiling is refused before any
 * call, rather than dispatched with an input budget of zero.
 *
 * ## What the worker may not do
 *
 * It is handed no tool invoker it did not already have, and the provider call is
 * *not* exposed to the model — the model returns a document, and this module
 * decides what that document means. There is no branch in which model output
 * selects a binding, widens a bound, adds a citation to the admitted set, or
 * marks anything complete.
 */
import type { JsonValue } from './types.js';
import type {
  AgenticNodeEvidenceDraft,
  AgenticNodeWorker,
  AgenticNodeWorkerContext,
  AgenticNodeWorkerOutcome,
} from './agenticNode.js';
import type { AgenticOutputSchema } from './agenticNodeSchema.js';
import {
  invokeGovernedModel,
  type AgenticAdmittedContextItem,
  type AgenticGovernedModelRequest,
  type AgenticProviderUsageRecord,
  type GovernedModelInvocationOptions,
} from './agenticModelProvider.js';

export interface AgenticModelWorkerOptions {
  readonly workerId: string;
  readonly capabilityId: string;
  /** Reviewed binding this capability is authorized to use. Never model-chosen. */
  readonly bindingId: string;
  readonly systemInstruction: string;
  readonly taskStatement: string;
  readonly outputSchema: AgenticOutputSchema;
  /**
   * Total token ceiling for this node, from its compiled budget. `null` is
   * refused: an unbounded model call is not something this fabric will make.
   */
  readonly maxTotalTokens: number | null;
  readonly maxCostMicros: number | null;
  /**
   * Resolves the admitted context items for the ids the caller accepted. Only
   * items whose id is in `acceptedContextIds` may be returned.
   */
  readonly admittedContext: (
    acceptedContextIds: readonly string[],
  ) => readonly AgenticAdmittedContextItem[];
  readonly provider: GovernedModelInvocationOptions;
  readonly attempt?: number;
  readonly signal?: AbortSignal;
  /** Observes every usage record produced, for callers that project them. */
  readonly onUsage?: (usage: readonly AgenticProviderUsageRecord[]) => void;
}

function typedFailure(code: string, message: string): AgenticNodeWorkerOutcome {
  return { ok: false, status: 'failed', errors: [{ code: 'AGENTIC_NODE_WORKER_FAILED', message: `${code}: ${message}` }] };
}

export function createAgenticModelWorker(options: AgenticModelWorkerOptions): AgenticNodeWorker {
  return {
    workerId: options.workerId,
    capabilityId: options.capabilityId,
    kind: 'model_worker',
    async execute(context: AgenticNodeWorkerContext): Promise<AgenticNodeWorkerOutcome> {
      const binding = options.provider.registry.resolve(options.bindingId);
      if (!binding) {
        // Refused before a worker could exist for this binding. Naming the
        // binding is safe; it is a reviewed identifier, never a secret.
        return {
          ok: false,
          status: 'denied',
          errors: [{
            code: 'AGENTIC_NODE_WORKER_UNAVAILABLE',
            message: `Provider binding "${options.bindingId}" is not in the reviewed registry.`,
          }],
        };
      }

      if (options.maxTotalTokens === null) {
        return typedFailure(
          'AGENTIC_PROVIDER_TOKEN_BOUND_REQUIRED',
          'A model node must declare a total token ceiling; an unbounded provider call is refused.',
        );
      }
      const maxOutputTokens = binding.maxOutputTokens;
      const maxInputTokens = options.maxTotalTokens - maxOutputTokens;
      if (maxInputTokens <= 0) {
        return typedFailure(
          'AGENTIC_PROVIDER_TOKEN_BOUND_INSUFFICIENT',
          `The node's ${options.maxTotalTokens} total token ceiling cannot cover binding "${binding.bindingId}"'s `
          + `${maxOutputTokens} output ceiling, leaving no input budget.`,
        );
      }

      // Only admitted ids reach the prompt. The filter is applied here as well
      // as by the caller because this is the last point before bytes leave the
      // process, and a context item that slipped through would be unrecoverable.
      const accepted = new Set(context.acceptedContextIds);
      const admitted = options
        .admittedContext(context.acceptedContextIds)
        .filter((item) => accepted.has(item.contextItemId));
      if (admitted.length === 0) {
        return typedFailure(
          'AGENTIC_PROVIDER_NO_ADMITTED_CONTEXT',
          'No admitted context item was available, so there is nothing this node could ground a claim in.',
        );
      }

      const request: AgenticGovernedModelRequest = {
        missionId: context.missionId,
        planId: context.planId,
        nodeId: context.nodeId,
        idempotencyKey: `${context.missionId}:${context.planId}:${context.nodeId}`,
        capabilityId: options.capabilityId,
        bindingId: options.bindingId,
        attempt: options.attempt ?? 1,
        systemInstruction: options.systemInstruction,
        taskStatement: options.taskStatement,
        admittedContext: admitted,
        outputSchema: options.outputSchema,
        evidenceRequirement: {
          minimumCitations: 1,
          citableContextIds: [...context.acceptedContextIds],
        },
        maxInputTokens,
        maxOutputTokens,
        maxTotalTokens: options.maxTotalTokens,
        maxCostMicros: options.maxCostMicros,
        deadlineAt: context.deadlineAt,
        ...(options.signal ? { signal: options.signal } : {}),
      };

      const outcome = await invokeGovernedModel(request, options.provider);
      options.onUsage?.(outcome.usage);

      // Each dispatched provider attempt is reported to the Runtime's own
      // accounting, failures included. A dispatch that produced no usable answer
      // still consumed an attempt against the node's model-call budget, and
      // pretending otherwise would let a failing binding be retried forever.
      for (const usage of outcome.usage) {
        context.recordModelCall({
          model: `${usage.providerName}/${usage.modelId}`,
          tokens: usage.totalTokens,
          costMicros: usage.monetaryCostMicros,
        });
      }

      if (!outcome.ok || outcome.structuredOutput === null) {
        const failure = outcome.failure;
        if (outcome.reconciliationRequired) {
          // `unavailable` is the fabric's word for "the answer is genuinely
          // unknown". The caller turns it into `reconciliation_required`, which
          // is the only state from which a human may decide what happened.
          return {
            ok: false,
            status: 'unavailable',
            errors: [{
              code: 'AGENTIC_NODE_WORKER_UNAVAILABLE',
              message: `${failure?.code ?? 'AGENTIC_PROVIDER_OUTCOME_UNKNOWN'}: ${failure?.message ?? 'The provider outcome could not be established.'}`,
            }],
          };
        }
        return {
          ok: false,
          status: failure?.kind === 'malformed_structured_output' ? 'validation_failed' : 'failed',
          errors: [{
            code: failure?.kind === 'malformed_structured_output'
              ? 'AGENTIC_NODE_OUTPUT_SCHEMA_VIOLATION'
              : 'AGENTIC_NODE_WORKER_FAILED',
            message: `${failure?.code ?? 'AGENTIC_PROVIDER_FAILED'}: ${failure?.message ?? 'The provider call did not succeed.'}`,
          }],
        };
      }

      // Evidence is what this node *read*, not what the model claimed. Every
      // draft cites an admitted context item, so the evidence policy is
      // satisfied by construction — while unsupported citations inside the
      // model's own claims survive into the document for the independent
      // verifier to reject. Laundering them here would remove the only signal
      // that a model cited something that does not exist.
      const evidence: AgenticNodeEvidenceDraft[] = admitted.map((item) => ({
        kind: 'context_reference',
        label: `admitted ${item.sourceType} ${item.sourceIdentity} read by ${options.capabilityId}`,
        sourceReference: item.contextItemId,
        content: { contextItemId: item.contextItemId, scope: item.scope } as JsonValue,
      }));

      return { ok: true, structuredOutput: outcome.structuredOutput, evidence };
    },
  };
}
