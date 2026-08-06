/**
 * CHANTER Agent Runtime — deterministic provider simulator.
 *
 * Exists so that every provider *failure* mode can be proven exactly, on demand,
 * in a unit test — timeouts, rate limits, malformed documents, unreported usage,
 * token overruns, cancellation — none of which a real provider can be asked to
 * produce on command without lying about what happened.
 *
 * It is deliberately **not** evidence of live-provider capability. A simulator
 * proves the fabric's handling of an outcome; only a real provider proves the
 * outcome can occur. Both matter, and conflating them is how a system claims a
 * capability it has never exercised. Every binding that points here declares
 * `mode: 'test'`, and the proof runner refuses to count a `test`-mode call as
 * live-provider evidence.
 */
import type { JsonValue } from '../types.js';
import type {
  AgenticProviderAdapter,
  AgenticProviderDispatch,
  AgenticProviderFailure,
  AgenticProviderRawResult,
} from '../agenticModelProvider.js';

export const SIMULATED_ADAPTER_ID = 'simulator.chat.v1' as const;

export type SimulatedProviderBehaviour =
  | {
    readonly kind: 'succeed';
    readonly document: JsonValue;
    readonly inputTokens: number;
    readonly outputTokens: number;
    /** Models a provider that states its own charge, rather than billing out of band. */
    readonly monetaryCostMicros?: number;
  }
  /** Returns a well-formed envelope whose content is not JSON at all. */
  | { readonly kind: 'malformed_json'; readonly inputTokens: number; readonly outputTokens: number }
  /** Returns valid JSON that violates the node's closed output schema. */
  | { readonly kind: 'schema_violation'; readonly document: JsonValue; readonly inputTokens: number; readonly outputTokens: number }
  /** Succeeds but reports no usage, so the call cannot be measured. */
  | { readonly kind: 'usage_missing'; readonly document: JsonValue }
  /** Succeeds but reports usage beyond the node's declared bound. */
  | { readonly kind: 'token_overrun'; readonly document: JsonValue; readonly inputTokens: number; readonly outputTokens: number }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'http_error'; readonly status: number };

export interface SimulatedProviderScript {
  /** Behaviour per binding id. A binding with no entry is treated as unavailable. */
  readonly behaviours: Readonly<Record<string, SimulatedProviderBehaviour>>;
  /**
   * Resolves a behaviour from the dispatch itself, consulted before
   * `behaviours`. Exists so a scenario can answer *with the prompt it was
   * given* — a simulator that cites context ids it was never shown would fail
   * the verifier for the wrong reason and prove nothing about the fabric.
   */
  readonly resolve?: (dispatch: AgenticProviderDispatch) => SimulatedProviderBehaviour | null;
  /** Observes every dispatch, so a test can count real invocations. */
  readonly onDispatch?: (bindingId: string) => void;
}

function failed(failure: AgenticProviderFailure): AgenticProviderRawResult {
  return {
    ok: false,
    providerRequestId: null,
    rawResponseText: null,
    contentText: null,
    inputTokens: null,
    outputTokens: null,
    finishReason: null,
    failure,
  };
}

function answered(
  contentText: string | null,
  inputTokens: number | null,
  outputTokens: number | null,
  bindingId: string,
  monetaryCostMicros: number | null = null,
): AgenticProviderRawResult {
  return {
    ok: true,
    providerRequestId: `sim-${bindingId}-${inputTokens ?? 0}-${outputTokens ?? 0}`,
    rawResponseText: JSON.stringify({ content: contentText, inputTokens, outputTokens }),
    contentText,
    inputTokens,
    outputTokens,
    monetaryCostMicros,
    finishReason: 'stop',
    failure: null,
  };
}

export function createSimulatedModelAdapter(script: SimulatedProviderScript): AgenticProviderAdapter {
  return {
    adapterId: SIMULATED_ADAPTER_ID,
    async invoke(dispatch: AgenticProviderDispatch): Promise<AgenticProviderRawResult> {
      const bindingId = dispatch.binding.bindingId;
      script.onDispatch?.(bindingId);
      const behaviour = script.resolve?.(dispatch) ?? script.behaviours[bindingId];
      if (!behaviour) {
        return failed({
          kind: 'provider_unavailable',
          code: 'AGENTIC_PROVIDER_UNREACHABLE',
          message: `The simulator has no scripted behaviour for binding "${bindingId}".`,
          outcomeUnknown: false,
        });
      }

      switch (behaviour.kind) {
        case 'succeed':
          return answered(
            JSON.stringify(behaviour.document),
            behaviour.inputTokens,
            behaviour.outputTokens,
            bindingId,
            behaviour.monetaryCostMicros ?? null,
          );
        case 'token_overrun':
          return answered(
            JSON.stringify(behaviour.document),
            behaviour.inputTokens,
            behaviour.outputTokens,
            bindingId,
          );
        case 'schema_violation':
          return answered(
            JSON.stringify(behaviour.document),
            behaviour.inputTokens,
            behaviour.outputTokens,
            bindingId,
          );
        case 'malformed_json':
          return answered('{"claims": [ this is not json', behaviour.inputTokens, behaviour.outputTokens, bindingId);
        case 'usage_missing':
          return answered(JSON.stringify(behaviour.document), null, null, bindingId);
        case 'unavailable':
          return failed({
            kind: 'provider_unavailable',
            code: 'AGENTIC_PROVIDER_UNREACHABLE',
            message: 'The simulated provider transport did not establish; no request reached the provider.',
            outcomeUnknown: false,
          });
        case 'rate_limited':
          return failed({
            kind: 'provider_rate_limited',
            code: 'AGENTIC_PROVIDER_RATE_LIMITED',
            message: 'The simulated provider rate-limited this request.',
            outcomeUnknown: false,
          });
        case 'timeout':
          return failed({
            kind: 'provider_timeout',
            code: 'AGENTIC_PROVIDER_TIMEOUT',
            message: 'The simulated provider did not answer within the node deadline; the outcome is unknown.',
            outcomeUnknown: true,
          });
        case 'cancelled':
          return failed({
            kind: 'provider_cancelled',
            code: 'AGENTIC_PROVIDER_CANCELLED_IN_FLIGHT',
            message: 'The simulated provider call was cancelled in flight; the outcome is unknown.',
            outcomeUnknown: true,
          });
        case 'http_error':
          return failed({
            kind: 'provider_error',
            code: 'AGENTIC_PROVIDER_HTTP_ERROR',
            message: `The simulated provider returned HTTP ${behaviour.status}.`,
            outcomeUnknown: false,
          });
      }
    },
  };
}
