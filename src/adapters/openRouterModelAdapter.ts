/**
 * CHANTER Agent Runtime — OpenRouter provider adapter.
 *
 * The first **billed** provider this fabric can reach, and it is here for one
 * specific reason: it is the cheapest correct answer to a question no other
 * available provider answers well — *what did this exact call actually cost?*
 *
 * Most inference APIs return token counts and leave money to a monthly invoice.
 * That forces a fabric to multiply tokens by a price it looked up somewhere,
 * which is an estimate wearing a measurement's clothes. OpenRouter returns the
 * amount charged to the account **in the response**, and exposes a separate
 * authenticated read that re-states the same charge from its own records. So
 * this adapter can report `provider_reported` cost honestly, and then prove it.
 *
 * ## OpenRouter is the counterparty, not the model vendor
 *
 * The account is charged by OpenRouter. The model may be DeepSeek, and the
 * request may be served by some upstream endpoint, but neither of those billed
 * CHANTER. So `providerName` is `openrouter`, the routed endpoint is recorded as
 * *provenance*, and `upstream_inference_cost` — what OpenRouter itself paid — is
 * never substituted for what CHANTER was charged. Blurring those would make the
 * financial record wrong in the one direction that matters, and would quietly
 * couple the cost story to a vendor CHANTER has no billing relationship with.
 *
 * ## Routing is pinned, never implicit
 *
 * `allow_fallbacks: false` and `require_parameters: true` are sent on every
 * request. Open routing would mean the binding's declared model is a *hint* —
 * a request could be silently served by a different endpoint at a different
 * price, under different data handling, possibly ignoring the JSON schema. Every
 * one of those breaks a property this fabric asserts. A request that cannot be
 * served under the declared terms must fail, not be re-homed.
 *
 * ## The parameter set is coupled to the pinned endpoint
 *
 * `require_parameters: true` filters routing to endpoints supporting **every**
 * parameter the request carries. Combined with `allow_fallbacks: false` and a
 * single pinned upstream, sending one parameter the pinned endpoint does not
 * support leaves *zero* eligible endpoints and the request is refused before any
 * inference — which reads as a total provider outage rather than as the
 * configuration error it is.
 *
 * So the body below sends the smallest parameter set the contract needs, and
 * every one of them is verified against the pinned endpoint's declared
 * capabilities. `seed` is deliberately **not** sent: most eligible endpoints for
 * this model do not support it, and nothing in this fabric depends on sampling
 * reproducibility — `temperature: 0` remains, the document is validated against
 * the closed schema on every call, and the artifact hash derives from verified
 * claims rather than from raw model text.
 *
 * Adding a parameter here is therefore a change that must be re-checked against
 * live endpoint truth. A test pins the exact set to force that.
 *
 * ## The credential
 *
 * Supplied by the caller from secure configuration, held only in this closure,
 * sent only as an `Authorization` header. It never reaches a binding, a usage
 * record, a failure message, or a log line — it is registered as a protected
 * value so the Runtime's existing redaction boundary scrubs it from any
 * diagnostic that might otherwise carry it.
 */
import type {
  AgenticProviderAdapter,
  AgenticProviderDispatch,
  AgenticProviderFailureKind,
  AgenticProviderRawResult,
  AgenticProviderReconciliation,
  AgenticProviderReconciliationRequest,
} from '../agenticModelProvider.js';
import {
  AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
  AGENTIC_RECONCILIATION_RETRY_CEILING_MS,
  AGENTIC_RECONCILIATION_TOLERANCE_MICROS,
  currencyToMicros,
} from '../agenticModelProvider.js';
import { safeProviderFailureMessage } from '../providerSafety.js';

export const OPENROUTER_ADAPTER_ID = 'openrouter.chat-completions.v1' as const;

export interface OpenRouterAdapterOptions {
  /** Origin only, e.g. `https://openrouter.ai`. Never derived from mission input. */
  readonly baseUrl: string;
  /** From secure configuration. Never persisted, never logged, never returned. */
  readonly apiKey: string;
  /**
   * Upstream endpoints this binding is permitted to be served by. Empty means
   * "do not pin", which is refused: an unpinned route is an unpriced route.
   */
  readonly allowedUpstreamProviders: readonly string[];
  /** Optional attribution headers OpenRouter surfaces on its dashboard. */
  readonly referer?: string;
  readonly title?: string;
  readonly fetchImpl?: typeof fetch;
}

interface OpenRouterChoice {
  readonly message?: { readonly content?: unknown };
  readonly finish_reason?: unknown;
  readonly native_finish_reason?: unknown;
}

interface OpenRouterUsage {
  readonly prompt_tokens?: unknown;
  readonly completion_tokens?: unknown;
  readonly total_tokens?: unknown;
  /** Amount charged to the OpenRouter account, in USD. */
  readonly cost?: unknown;
  readonly cost_details?: { readonly upstream_inference_cost?: unknown };
}

interface OpenRouterResponse {
  readonly id?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly choices?: readonly OpenRouterChoice[];
  readonly usage?: OpenRouterUsage;
  readonly error?: { readonly message?: unknown; readonly code?: unknown };
}

interface OpenRouterGeneration {
  readonly id?: unknown;
  readonly total_cost?: unknown;
  readonly upstream_inference_cost?: unknown;
  readonly provider_name?: unknown;
  readonly upstream_id?: unknown;
  readonly tokens_prompt?: unknown;
  readonly tokens_completion?: unknown;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Rejects anything that is not a bare http(s) origin. */
function assertPlainOrigin(baseUrl: string): URL {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`OpenRouter base URL must be http or https, received "${url.protocol}".`);
  }
  if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('OpenRouter base URL must be an origin with no path, query, or fragment.');
  }
  return url;
}

function failed(
  kind: AgenticProviderFailureKind,
  code: string,
  message: string,
  outcomeUnknown: boolean,
  protectedValues: readonly string[],
): AgenticProviderRawResult {
  return {
    ok: false,
    providerRequestId: null,
    rawResponseText: null,
    contentText: null,
    inputTokens: null,
    outputTokens: null,
    monetaryCostMicros: null,
    finishReason: null,
    failure: {
      kind,
      code,
      // Scrubs the credential and any other protected value out of a diagnostic
      // before it can reach a durable record.
      message: safeProviderFailureMessage(message, protectedValues),
      outcomeUnknown,
    },
  };
}

export function createOpenRouterModelAdapter(
  options: OpenRouterAdapterOptions,
): AgenticProviderAdapter {
  const origin = assertPlainOrigin(options.baseUrl);
  if (!options.apiKey.trim()) {
    throw new Error('OpenRouter adapter requires an API key from secure configuration.');
  }
  if (options.allowedUpstreamProviders.length === 0) {
    throw new Error(
      'OpenRouter adapter requires an explicit upstream provider allowlist; open routing would make the '
      + 'binding\'s declared model, price, and data handling advisory rather than binding.',
    );
  }
  const completionsUrl = new URL('/api/v1/chat/completions', origin).toString();
  const generationUrl = new URL('/api/v1/generation', origin);
  const doFetch = options.fetchImpl ?? fetch;
  const protectedValues = Object.freeze([options.apiKey]);

  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    authorization: `Bearer ${options.apiKey}`,
    ...(options.referer ? { 'http-referer': options.referer } : {}),
    ...(options.title ? { 'x-title': options.title } : {}),
  });

  return {
    adapterId: OPENROUTER_ADAPTER_ID,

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
        const response = await doFetch(completionsUrl, {
          method: 'POST',
          headers: headers(),
          signal: timeout.signal,
          body: JSON.stringify({
            model: dispatch.binding.modelId,
            // The whole reason this provider was selected: it states what it
            // charged, so cost is measured rather than derived from a price list.
            usage: { include: true },
            provider: {
              only: [...options.allowedUpstreamProviders],
              // A request that cannot be served under the declared terms must
              // fail, not be silently re-homed to a different price or policy.
              allow_fallbacks: false,
              require_parameters: true,
            },
            // Reasoning is **disabled**, not merely hidden.
            //
            // `exclude: true` means "generate reasoning, do not return it": the
            // tokens are still produced, still consume `max_tokens`, and are
            // still billed. On a reasoning-capable model that silently spends
            // the completion budget on text nobody ever sees, and then truncates
            // the answer that was actually wanted — the first live billed run
            // returned JSON cut off mid-string at character 252 of a 1 024-token
            // budget, having paid for roughly nine hundred discarded tokens.
            //
            // `enabled: false` asks the model not to reason at all. This node
            // does not need deliberation: it maps admitted evidence onto a
            // closed schema, and the answer is checked by an independent
            // verifier rather than trusted for its introspection. Disabling
            // reasoning is therefore both cheaper and more likely to produce a
            // complete document — and it remains the case that no hidden
            // reasoning is ever requested, returned, or stored.
            reasoning: { enabled: false },
            temperature: 0,
            max_tokens: dispatch.maxOutputTokens,
            ...(dispatch.binding.structuredOutputMode === 'json_schema'
              ? {
                response_format: {
                  type: 'json_schema',
                  json_schema: { name: 'agentic_node_output', strict: true, schema: dispatch.jsonSchema },
                },
              }
              : { response_format: { type: 'json_object' } }),
            messages: [
              { role: 'system', content: dispatch.systemInstruction },
              { role: 'user', content: dispatch.userInput },
            ],
          }),
        });

        const text = await response.text();
        if (!response.ok) {
          // 402 is the one status that means "no charge occurred, and none could
          // have" — insufficient credit is refused before any inference.
          const known = response.status === 402
            ? { kind: 'provider_unavailable' as const, code: 'AGENTIC_PROVIDER_INSUFFICIENT_CREDIT' }
            : response.status === 429
              ? { kind: 'provider_rate_limited' as const, code: 'AGENTIC_PROVIDER_RATE_LIMITED' }
              : response.status === 401 || response.status === 403
                ? { kind: 'binding_unavailable' as const, code: 'AGENTIC_PROVIDER_NOT_AUTHORIZED' }
                : { kind: 'provider_error' as const, code: 'AGENTIC_PROVIDER_HTTP_ERROR' };
          return failed(
            known.kind,
            known.code,
            `The provider returned HTTP ${response.status}.`,
            false,
            protectedValues,
          );
        }

        let parsed: OpenRouterResponse;
        try {
          parsed = JSON.parse(text) as OpenRouterResponse;
        } catch {
          return failed(
            'provider_error',
            'AGENTIC_PROVIDER_ENVELOPE_NOT_JSON',
            'The provider returned a response envelope that is not JSON.',
            false,
            protectedValues,
          );
        }

        // OpenRouter can return HTTP 200 with an error body when an upstream
        // endpoint refuses. That is still a decided outcome, not an unknown one.
        if (parsed.error) {
          return failed(
            'provider_error',
            'AGENTIC_PROVIDER_UPSTREAM_ERROR',
            `The routed endpoint refused the request: ${String(parsed.error.message ?? 'no message')}`,
            false,
            protectedValues,
          );
        }

        const choice = parsed.choices?.[0];
        const usage = parsed.usage ?? {};
        const cost = typeof usage.cost === 'number' ? usage.cost : null;
        return {
          ok: true,
          // The generation id, which is exactly what the reconciliation endpoint
          // is keyed by. Recorded, never invented.
          providerRequestId: stringOrNull(parsed.id),
          rawResponseText: text,
          contentText: typeof choice?.message?.content === 'string' ? choice.message.content : null,
          inputTokens: integerOrNull(usage.prompt_tokens),
          outputTokens: integerOrNull(usage.completion_tokens),
          // `null` when the provider stated no charge — the port then reports
          // `not_measured` rather than inventing a zero.
          monetaryCostMicros: currencyToMicros(cost),
          finishReason: stringOrNull(choice?.finish_reason),
          failure: null,
        };
      } catch (error) {
        if (dispatch.signal.aborted) {
          return failed(
            'provider_cancelled',
            'AGENTIC_PROVIDER_CANCELLED_IN_FLIGHT',
            'The provider call was cancelled while in flight; whether a charge occurred is unknown.',
            true,
            protectedValues,
          );
        }
        if (timedOut) {
          return failed(
            'provider_timeout',
            'AGENTIC_PROVIDER_TIMEOUT',
            'The provider did not answer within the node deadline; whether a charge occurred is unknown.',
            true,
            protectedValues,
          );
        }
        const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
        const code = typeof cause?.code === 'string' ? cause.code : '';
        if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
          return failed(
            'provider_unavailable',
            'AGENTIC_PROVIDER_UNREACHABLE',
            `The provider transport did not establish (${code}); no request reached the provider.`,
            false,
            protectedValues,
          );
        }
        return failed(
          'provider_timeout',
          'AGENTIC_PROVIDER_TRANSPORT_FAILED',
          `The provider transport failed after dispatch; whether a charge occurred is unknown${code ? ` (${code})` : ''}.`,
          true,
          protectedValues,
        );
      } finally {
        clearTimeout(timer);
        timeout.signal.removeEventListener('abort', markTimeout);
        dispatch.signal.removeEventListener('abort', cancel);
      }
    },

    /**
     * Re-reads the charge from OpenRouter's own generation record.
     *
     * A pure read against a different endpoint, keyed by the generation id the
     * invocation returned. It cannot produce a charge, and any failure to obtain
     * it yields `unavailable` — never a fabricated match.
     *
     * ## Why this polls
     *
     * The generation record is written **after** the completion returns. A
     * lookup issued immediately therefore races OpenRouter's own bookkeeping and
     * legitimately finds nothing: the first live billed run asked three
     * milliseconds after recording each charge and got `HTTP 404` twice, for two
     * generations that had genuinely been billed.
     *
     * So `404` here does not mean "no such generation". It means "not yet", and
     * the only way to tell those apart is to ask again, a bounded number of
     * times, and then stop. `429` and `5xx` are transient for the same reason.
     * Everything else — `401`, `403`, any other `4xx` — is a decided answer that
     * re-asking cannot change, and is returned immediately rather than burning
     * the whole budget on a refusal that will keep being a refusal.
     *
     * A record that exists but carries no `total_cost` is also treated as "not
     * yet": the row is created before the cost field settles, and a cost that
     * has not settled is not evidence of what was charged.
     */
    async reconcile(
      request: AgenticProviderReconciliationRequest,
    ): Promise<AgenticProviderReconciliation> {
      const url = new URL(generationUrl.toString());
      url.searchParams.set('id', request.providerRequestId);
      const maxAttempts = Math.max(1, Math.trunc(request.maxAttempts));
      let attempts = 0;
      let lastDetail = 'The generation lookup was never attempted.';

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        // A cancelled reconciliation stops asking. It never fabricates a
        // verdict, and it reports how far it got.
        if (request.signal.aborted) {
          lastDetail = 'The billing lookup was cancelled before the provider record could be confirmed.';
          break;
        }
        if (attempt > 0) {
          const delay = Math.min(
            request.retryDelayMs * 2 ** (attempt - 1),
            AGENTIC_RECONCILIATION_RETRY_CEILING_MS,
          );
          await request.wait(delay);
        }

        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), request.timeoutMs);
        const cancel = (): void => timeout.abort();
        request.signal.addEventListener('abort', cancel, { once: true });
        attempts += 1;

        try {
          const response = await doFetch(url.toString(), {
            method: 'GET',
            headers: headers(),
            signal: timeout.signal,
          });

          if (!response.ok) {
            const retryable = response.status === 404 || response.status === 429 || response.status >= 500;
            lastDetail = response.status === 404
              ? `The provider's generation record was not yet available after ${attempts} lookup(s) (HTTP 404).`
              : `The generation lookup returned HTTP ${response.status}.`;
            if (!retryable) {
              return {
                ...AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
                evidenceType: 'provider_generation_lookup',
                verdict: 'unavailable',
                attempts,
                detail: lastDetail,
                checkedAt: new Date().toISOString(),
              };
            }
            continue;
          }

          const body = (await response.json()) as { data?: OpenRouterGeneration };
          const generation = body.data ?? {};
          const externalAmountMicros = currencyToMicros(
            typeof generation.total_cost === 'number' ? generation.total_cost : null,
          );
          if (externalAmountMicros === null) {
            // The row exists but its cost has not settled. Same class of
            // "not yet" as a 404, and treated the same way.
            lastDetail = `The provider's record carried no settled charge after ${attempts} lookup(s).`;
            continue;
          }

          const recorded = request.recordedCostMicros;
          const deltaMicros = recorded !== null ? externalAmountMicros - recorded : null;
          const verdict = deltaMicros === null
            ? 'unavailable'
            : Math.abs(deltaMicros) <= AGENTIC_RECONCILIATION_TOLERANCE_MICROS
              ? 'matched'
              : 'mismatched';

          return {
            evidenceType: 'provider_generation_lookup',
            verdict,
            attempts,
            externalAmountMicros,
            deltaMicros,
            upstreamProvider: stringOrNull(generation.provider_name),
            upstreamRequestId: stringOrNull(generation.upstream_id),
            // Provenance only. This is what the counterparty paid, not what
            // CHANTER was charged, and it is never used as the spend figure.
            upstreamInferenceCostMicros: currencyToMicros(
              typeof generation.upstream_inference_cost === 'number'
                ? generation.upstream_inference_cost
                : null,
            ),
            detail: verdict === 'mismatched'
              ? `The provider's own record differs from the recorded charge by ${deltaMicros} micros.`
              : verdict === 'unavailable'
                ? 'The provider stated a charge, but this fabric recorded none to compare it against.'
                : null,
            checkedAt: new Date().toISOString(),
          };
        } catch (error) {
          // A transport failure on a *read* costs nothing and may well be
          // transient, so it consumes an attempt rather than the whole budget.
          lastDetail = safeProviderFailureMessage(
            `The generation lookup failed: ${error instanceof Error ? error.message : String(error)}`,
            protectedValues,
          );
        } finally {
          clearTimeout(timer);
          request.signal.removeEventListener('abort', cancel);
        }
      }

      // Bounded means bounded. The charge stays recorded and unconfirmed, which
      // is the honest state — and the standalone pass can ask again later.
      return {
        ...AGENTIC_RECONCILIATION_NOT_ATTEMPTED,
        evidenceType: 'provider_generation_lookup',
        verdict: 'unavailable',
        attempts,
        detail: lastDetail,
        checkedAt: new Date().toISOString(),
      };
    },
  };
}
