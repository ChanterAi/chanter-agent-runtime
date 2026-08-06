/**
 * CHANTER Agent Runtime — Ollama provider adapter.
 *
 * A real model provider running as a local process. It is a genuine inference
 * engine, not a simulator: it reports measured `prompt_eval_count` and
 * `eval_count` token usage and honours JSON-schema constrained decoding. What it
 * is *not* is a billed external provider — there is no invoice, no account, and
 * no charge, which is why any binding pointing here must declare
 * `unpriced_local_compute` and accept that a monetary ceiling is unenforceable
 * against it.
 *
 * ## Two deliberate settings
 *
 * `think: false` suppresses the model's hidden reasoning channel. Models in this
 * family can emit a separate reasoning stream, and this fabric must never
 * persist one — the cheapest way to guarantee that is to not request it.
 *
 * `temperature: 0` with a fixed `seed` makes a run reproducible enough to
 * debug. It does not make the model deterministic, and nothing downstream
 * assumes it does: the output is validated against the closed schema every time.
 *
 * ## Configuration, not input
 *
 * The base URL comes from the caller's configuration and is checked to be a
 * plain http(s) origin. No part of it may originate in mission text — a provider
 * URL chosen by a submission is an exfiltration channel wearing a config's
 * clothes.
 */
import type {
  AgenticProviderAdapter,
  AgenticProviderDispatch,
  AgenticProviderRawResult,
} from '../agenticModelProvider.js';

export const OLLAMA_ADAPTER_ID = 'ollama.chat.v1' as const;

export interface OllamaAdapterOptions {
  /** Origin only, e.g. `http://127.0.0.1:11434`. Never derived from mission input. */
  readonly baseUrl: string;
  /** Fixed seed so a run can be reproduced while debugging. */
  readonly seed?: number;
  readonly fetchImpl?: typeof fetch;
}

interface OllamaChatResponse {
  readonly message?: { readonly content?: unknown };
  readonly done_reason?: unknown;
  readonly prompt_eval_count?: unknown;
  readonly eval_count?: unknown;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/** Rejects anything that is not a bare http(s) origin. */
function assertPlainOrigin(baseUrl: string): URL {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Ollama base URL must be http or https, received "${url.protocol}".`);
  }
  if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('Ollama base URL must be an origin with no path, query, or fragment.');
  }
  return url;
}

function classify(error: unknown, timedOut: boolean, cancelled: boolean): AgenticProviderRawResult {
  if (cancelled) {
    return raw({
      kind: 'provider_cancelled',
      code: 'AGENTIC_PROVIDER_CANCELLED_IN_FLIGHT',
      message: 'The provider call was cancelled while in flight; whether the provider completed work is unknown.',
      outcomeUnknown: true,
    });
  }
  if (timedOut) {
    return raw({
      kind: 'provider_timeout',
      code: 'AGENTIC_PROVIDER_TIMEOUT',
      message: 'The provider did not answer within the node deadline; the outcome is unknown.',
      outcomeUnknown: true,
    });
  }
  // A refused connection is the one transport failure with a knowable outcome:
  // nothing was dispatched, so nothing was computed and nothing was charged.
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNRESET') {
    return raw({
      kind: 'provider_unavailable',
      code: 'AGENTIC_PROVIDER_UNREACHABLE',
      message: `The provider transport did not establish (${code}); no request reached the provider.`,
      outcomeUnknown: false,
    });
  }
  return raw({
    kind: 'provider_timeout',
    code: 'AGENTIC_PROVIDER_TRANSPORT_FAILED',
    message: `The provider transport failed after dispatch; the outcome is unknown${code ? ` (${code})` : ''}.`,
    outcomeUnknown: true,
  });
}

function raw(failure: AgenticProviderRawResult['failure']): AgenticProviderRawResult {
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

export function createOllamaModelAdapter(options: OllamaAdapterOptions): AgenticProviderAdapter {
  const origin = assertPlainOrigin(options.baseUrl);
  const endpoint = new URL('/api/chat', origin).toString();
  const doFetch = options.fetchImpl ?? fetch;

  return {
    adapterId: OLLAMA_ADAPTER_ID,
    async invoke(dispatch: AgenticProviderDispatch): Promise<AgenticProviderRawResult> {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), dispatch.timeoutMs);
      let timedOut = false;
      const markTimeout = (): void => {
        timedOut = true;
      };
      timeout.signal.addEventListener('abort', markTimeout, { once: true });
      const cancel = (): void => timeout.abort();
      dispatch.signal.addEventListener('abort', cancel, { once: true });

      try {
        const response = await doFetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: timeout.signal,
          body: JSON.stringify({
            model: dispatch.binding.modelId,
            stream: false,
            // No hidden reasoning is requested, so none can be persisted.
            think: false,
            options: {
              temperature: 0,
              seed: options.seed ?? 7,
              num_predict: dispatch.maxOutputTokens,
            },
            ...(dispatch.binding.structuredOutputMode === 'json_schema'
              ? { format: dispatch.jsonSchema }
              : { format: 'json' }),
            messages: [
              { role: 'system', content: dispatch.systemInstruction },
              { role: 'user', content: dispatch.userInput },
            ],
          }),
        });

        const text = await response.text();
        if (!response.ok) {
          return {
            ok: false,
            providerRequestId: null,
            rawResponseText: text,
            contentText: null,
            inputTokens: null,
            outputTokens: null,
            finishReason: null,
            failure: response.status === 429
              ? {
                kind: 'provider_rate_limited',
                code: 'AGENTIC_PROVIDER_RATE_LIMITED',
                message: 'The provider rate-limited this request.',
                outcomeUnknown: false,
              }
              : {
                kind: 'provider_error',
                code: 'AGENTIC_PROVIDER_HTTP_ERROR',
                message: `The provider returned HTTP ${response.status}.`,
                outcomeUnknown: false,
              },
          };
        }

        let parsed: OllamaChatResponse;
        try {
          parsed = JSON.parse(text) as OllamaChatResponse;
        } catch {
          return {
            ok: false,
            providerRequestId: null,
            rawResponseText: text,
            contentText: null,
            inputTokens: null,
            outputTokens: null,
            finishReason: null,
            failure: {
              kind: 'provider_error',
              code: 'AGENTIC_PROVIDER_ENVELOPE_NOT_JSON',
              message: 'The provider returned a response envelope that is not JSON.',
              outcomeUnknown: false,
            },
          };
        }

        const content = parsed.message?.content;
        return {
          ok: true,
          // Ollama issues no request identifier. Reported as an explicit `null`
          // rather than a synthesized one: a fabricated id is worse than none,
          // because it looks like something that could be looked up.
          providerRequestId: null,
          rawResponseText: text,
          contentText: typeof content === 'string' ? content : null,
          inputTokens: integerOrNull(parsed.prompt_eval_count),
          outputTokens: integerOrNull(parsed.eval_count),
          finishReason: typeof parsed.done_reason === 'string' ? parsed.done_reason : null,
          failure: null,
        };
      } catch (error) {
        return classify(error, timedOut, dispatch.signal.aborted);
      } finally {
        clearTimeout(timer);
        timeout.signal.removeEventListener('abort', markTimeout);
        dispatch.signal.removeEventListener('abort', cancel);
      }
    },
  };
}
