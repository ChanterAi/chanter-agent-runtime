/**
 * Billed external provider cost authority — contract tests.
 *
 * Every test here runs against **recorded OpenRouter response shapes**, not a
 * live provider. That is deliberate and is stated in the result artifact: these
 * prove the fabric's *handling* of a billed charge, and only a live call can
 * prove a charge occurred. Conflating the two is exactly how a system claims a
 * financial capability it has never exercised.
 *
 * What they do prove, deterministically and for free:
 *
 *   - the credential is required, and never escapes into any observable value;
 *   - routing is pinned, so the declared model and price are binding;
 *   - a stated charge becomes `provider_reported` cost, and an absent one
 *     becomes `null` rather than `0`;
 *   - the charge is independently re-read, and a disagreement is reported as a
 *     mismatch rather than smoothed away.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createOpenRouterModelAdapter,
  OPENROUTER_ADAPTER_ID,
} from '../src/adapters/openRouterModelAdapter.js';
import {
  AGENTIC_RECONCILIATION_TOLERANCE_MICROS,
  createAgenticProviderBindingRegistry,
  createInMemoryAgenticProviderUsageStore,
  currencyToMicros,
  invokeGovernedModel,
  reconcileRecordedCharges,
  type AgenticGovernedModelRequest,
  type AgenticProviderAdapter,
  type AgenticProviderBinding,
} from '../src/agenticModelProvider.js';
import { agenticSchemaToJsonSchema, type AgenticOutputSchema } from '../src/agenticNodeSchema.js';
import type { JsonValue } from '../src/types.js';

/** Never a real credential. Long enough to exercise the redaction boundary. */
const FAKE_KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd';
/**
 * The pinned upstream slug, matching the reviewed production allowlist.
 *
 * Named exactly as the endpoint's `tag`, not its display `provider_name` — the
 * distinction that broke the first billed run, so the fixture states it.
 */
const UPSTREAM = ['baidu/fp8'] as const;

const SCHEMA: AgenticOutputSchema = {
  kind: 'object',
  fields: {
    claims: {
      kind: 'array',
      items: {
        kind: 'object',
        fields: {
          claimId: { kind: 'string', minLength: 1, maxLength: 64 },
          statement: { kind: 'string', minLength: 1, maxLength: 600 },
          confidence: { kind: 'enum', values: ['high', 'medium', 'low'] },
          evidenceRefs: {
            kind: 'array',
            items: { kind: 'string', minLength: 1, maxLength: 200 },
            minItems: 1,
            maxItems: 8,
          },
        },
      },
      minItems: 1,
      maxItems: 16,
    },
  },
};

const DOCUMENT: JsonValue = {
  claims: [{ claimId: 'c1', statement: 'Operator owns plan authority.', confidence: 'high', evidenceRefs: ['ctx-1'] }],
};

/** A recorded OpenRouter chat-completions envelope. */
function completionBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: 'gen-abc123',
    provider: 'DeepSeek',
    model: 'deepseek/deepseek-v4-flash',
    choices: [{ message: { content: JSON.stringify(DOCUMENT) }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 1364,
      completion_tokens: 740,
      total_tokens: 2104,
      cost: 0.00025108,
      cost_details: { upstream_inference_cost: 0.00019 },
    },
    ...overrides,
  };
}

/** A recorded OpenRouter generation-lookup envelope. */
function generationBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    data: {
      id: 'gen-abc123',
      total_cost: 0.00025108,
      upstream_inference_cost: 0.00019,
      provider_name: 'DeepSeek',
      upstream_id: 'upstream-xyz',
      tokens_prompt: 1364,
      tokens_completion: 740,
      ...overrides,
    },
  };
}

interface Captured {
  readonly urls: string[];
  readonly bodies: Record<string, unknown>[];
  readonly headers: Record<string, string>[];
}

function stubFetch(
  responder: (url: string) => { status?: number; body: unknown },
  captured: Captured,
): typeof fetch {
  return (async (url: string, init: { body?: string; headers?: Record<string, string> } = {}) => {
    captured.urls.push(url);
    captured.headers.push(init.headers ?? {});
    if (init.body) captured.bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    const { status = 200, body } = responder(url);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      json: async () => body,
    };
  }) as unknown as typeof fetch;
}

function newCaptured(): Captured {
  return { urls: [], bodies: [], headers: [] };
}

function adapter(
  responder: (url: string) => { status?: number; body: unknown },
  captured: Captured = newCaptured(),
): { adapter: AgenticProviderAdapter; captured: Captured } {
  return {
    adapter: createOpenRouterModelAdapter({
      baseUrl: 'https://openrouter.ai',
      apiKey: FAKE_KEY,
      allowedUpstreamProviders: UPSTREAM,
      fetchImpl: stubFetch(responder, captured),
    }),
    captured,
  };
}

function binding(overrides: Partial<AgenticProviderBinding> = {}): AgenticProviderBinding {
  return {
    bindingId: 'external.openrouter.deepseek-v4-flash.judgment',
    providerName: 'openrouter',
    adapterId: OPENROUTER_ADAPTER_ID,
    modelId: 'deepseek/deepseek-v4-flash',
    enabled: true,
    structuredOutputMode: 'json_schema',
    maxContextTokens: 32_000,
    maxOutputTokens: 1_024,
    timeoutMs: 60_000,
    pricing: {
      costMode: 'provider_reported',
      pricingRevision: null,
      inputMicrosPerMillionTokens: null,
      outputMicrosPerMillionTokens: null,
      unpricedReason: null,
    },
    retryPolicy: { maxAttempts: 1, fallbackOnRateLimit: false },
    fallbackBindingId: null,
    dataHandlingClass: 'external_processor',
    mode: 'live',
    ...overrides,
  };
}

/**
 * A reconciliation request with the waits stubbed out.
 *
 * The backoff schedule is recorded rather than slept through, so a test can
 * prove the *sequence* of lookups — and that it stayed bounded — in
 * milliseconds instead of the seconds the real schedule implies.
 */
function reconcileRequest(
  overrides: Partial<Parameters<NonNullable<AgenticProviderAdapter['reconcile']>>[0]> = {},
  waits: number[] = [],
): Parameters<NonNullable<AgenticProviderAdapter['reconcile']>>[0] {
  return {
    binding: binding(),
    providerRequestId: 'gen-abc123',
    recordedCostMicros: 252,
    timeoutMs: 10_000,
    maxAttempts: 1,
    retryDelayMs: 500,
    wait: async (milliseconds: number) => {
      waits.push(milliseconds);
    },
    signal: new AbortController().signal,
    ...overrides,
  };
}

function dispatch(): Parameters<AgenticProviderAdapter['invoke']>[0] {
  return {
    binding: binding(),
    systemInstruction: 'Return only JSON matching the schema.',
    userInput: '## CONTEXT_ID: ctx-1\nOperator owns plan authority.',
    jsonSchema: agenticSchemaToJsonSchema(SCHEMA),
    maxOutputTokens: 800,
    timeoutMs: 30_000,
    signal: new AbortController().signal,
  };
}

describe('openrouter adapter construction', () => {
  it('refuses to exist without a credential', () => {
    assert.throws(
      () => createOpenRouterModelAdapter({
        baseUrl: 'https://openrouter.ai',
        apiKey: '   ',
        allowedUpstreamProviders: UPSTREAM,
      }),
      /requires an API key from secure configuration/,
    );
  });

  it('refuses an unpinned route, because an unpinned route is an unpriced route', () => {
    assert.throws(
      () => createOpenRouterModelAdapter({
        baseUrl: 'https://openrouter.ai',
        apiKey: FAKE_KEY,
        allowedUpstreamProviders: [],
      }),
      /explicit upstream provider allowlist/,
    );
  });

  it('refuses a base URL carrying a path, query, fragment, or foreign scheme', () => {
    for (const baseUrl of ['https://openrouter.ai/api/v1', 'https://openrouter.ai/?k=1']) {
      assert.throws(
        () => createOpenRouterModelAdapter({ baseUrl, apiKey: FAKE_KEY, allowedUpstreamProviders: UPSTREAM }),
        /origin with no path/,
      );
    }
    assert.throws(
      () => createOpenRouterModelAdapter({
        baseUrl: 'file://openrouter.ai',
        apiKey: FAKE_KEY,
        allowedUpstreamProviders: UPSTREAM,
      }),
      /must be http or https/,
    );
  });
});

describe('the request is pinned, priced, and reasoning-free', () => {
  it('pins routing, requires parameters, and forbids silent re-homing', async () => {
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    const body = captured.bodies[0] as Record<string, Record<string, unknown>>;
    assert.deepEqual(body.provider.only, ['baidu/fp8']);
    assert.equal(body.provider.allow_fallbacks, false, 'a re-homed request is a re-priced request');
    assert.equal(body.provider.require_parameters, true, 'an endpoint ignoring the schema must not serve this');
  });

  it('asks the provider to state what it charged', async () => {
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    const body = captured.bodies[0] as Record<string, Record<string, unknown>>;
    assert.equal(body.usage.include, true, 'without this there is no measured cost, only an estimate');
  });

  it('sends exactly the reviewed parameter set, and no more', async () => {
    // `require_parameters: true` filters routing to endpoints supporting every
    // parameter present. With `allow_fallbacks: false` and one pinned upstream,
    // a single unsupported parameter leaves zero eligible endpoints and the
    // request is refused before inference — indistinguishable, from the outside,
    // from a total provider outage.
    //
    // This set is verified against the pinned endpoint's declared capabilities
    // (baidu/fp8, observed 2026-08-07). Adding to it requires re-reading live
    // endpoint truth, which is what this assertion exists to force.
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    const body = captured.bodies[0] as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(body).sort(),
      ['max_tokens', 'messages', 'model', 'provider', 'reasoning', 'response_format', 'temperature', 'usage'],
    );
  });

  it('does not send seed, which the pinned endpoint does not support', async () => {
    // Nothing in this fabric depends on sampling reproducibility: temperature is
    // zero, the document is schema-validated on every call, and the artifact
    // hash derives from verified claims rather than raw model text. Sending a
    // seed the endpoint cannot honour would cost the whole route.
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    assert.equal((captured.bodies[0] as Record<string, unknown>).seed, undefined);
  });

  it('disables reasoning outright rather than merely hiding it', async () => {
    // `exclude: true` would still generate, bill for, and spend the completion
    // budget on reasoning tokens nobody ever sees — which is what truncated the
    // first live billed document mid-string. `enabled: false` asks for none.
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    const body = captured.bodies[0] as Record<string, Record<string, unknown>>;
    assert.equal(body.reasoning.enabled, false, 'reasoning must be disabled, not merely excluded');
    assert.equal(body.reasoning.exclude, undefined, 'hiding reasoning is not the same as not paying for it');
  });

  it('keeps structured output required while reasoning is disabled', async () => {
    // The two must hold together: disabling reasoning must not become a route
    // to a laxer output contract. The schema stays strict and closed.
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    const body = captured.bodies[0] as Record<string, Record<string, Record<string, unknown>>>;
    assert.equal((body.reasoning as unknown as Record<string, unknown>).enabled, false);
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.equal((body.response_format.json_schema.schema as Record<string, unknown>).additionalProperties, false);
    // `reasoning` stays a declared parameter of the request, so the pinned
    // route must continue to support it under `require_parameters: true`.
    assert.ok('reasoning' in body, 'reasoning remains an explicit request parameter');
  });

  it('sends the closed schema as a strict json_schema response format', async () => {
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    const body = captured.bodies[0] as Record<string, Record<string, Record<string, unknown>>>;
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.equal((body.response_format.json_schema.schema as Record<string, unknown>).additionalProperties, false);
  });
});

describe('measured monetary cost', () => {
  it('records the charge the provider stated, in micros', async () => {
    const { adapter: openRouter } = adapter(() => ({ body: completionBody() }));
    const result = await openRouter.invoke(dispatch());
    assert.equal(result.ok, true);
    assert.equal(result.inputTokens, 1364);
    assert.equal(result.outputTokens, 740);
    // ceil(0.00025108 * 1e6) == 252
    assert.equal(result.monetaryCostMicros, 252);
    assert.equal(result.providerRequestId, 'gen-abc123');
    assert.equal(result.finishReason, 'stop');
  });

  it('reports an absent charge as null, never as zero', async () => {
    const { adapter: openRouter } = adapter(() => ({
      body: completionBody({
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    }));
    const result = await openRouter.invoke(dispatch());
    assert.equal(result.monetaryCostMicros, null, 'an unstated charge is unknown, not free');
    assert.equal(result.inputTokens, 10);
  });

  it('never rounds a real sub-micro charge down to zero', () => {
    assert.equal(currencyToMicros(0.0000004), 1, 'money that was spent must never read as zero');
    assert.equal(currencyToMicros(0.00025108), 252, 'a genuine fraction of a micro rounds up');
    // 0.000253 * 1e6 is 253.00000000000003 in binary floating point. Rounding
    // that up would inflate an exact charge, so representation noise is absorbed.
    assert.equal(currencyToMicros(0.000253), 253, 'float noise must not invent a micro');
    assert.equal(currencyToMicros(0.000001), 1);
    assert.equal(currencyToMicros(0), 0, 'an actual zero charge stays zero');
    assert.equal(currencyToMicros(null), null);
    assert.equal(currencyToMicros(-1), null, 'a negative charge is not a charge');
    assert.equal(currencyToMicros(Number.NaN), null);
  });
});

describe('independent billing reconciliation', () => {
  it('matches the recorded charge against the provider\'s own generation record', async () => {
    const { adapter: openRouter, captured } = adapter((url) =>
      url.includes('/generation') ? { body: generationBody() } : { body: completionBody() });
    const reconciliation = await openRouter.reconcile!(reconcileRequest());
    assert.equal(reconciliation.evidenceType, 'provider_generation_lookup');
    assert.equal(reconciliation.verdict, 'matched');
    assert.equal(reconciliation.attempts, 1, 'a record that is already there needs exactly one lookup');
    assert.equal(reconciliation.externalAmountMicros, 252);
    assert.equal(reconciliation.deltaMicros, 0);
    assert.equal(reconciliation.upstreamProvider, 'DeepSeek');
    assert.equal(reconciliation.upstreamRequestId, 'upstream-xyz');
    assert.equal(reconciliation.upstreamInferenceCostMicros, 190);
    assert.match(captured.urls.at(-1) ?? '', /\/api\/v1\/generation\?id=gen-abc123$/);
  });

  it('tolerates only sub-micro rounding, and reports anything larger as a mismatch', async () => {
    const withinTolerance = adapter((url) =>
      url.includes('/generation') ? { body: generationBody({ total_cost: 0.000253 }) } : { body: completionBody() });
    const near = await withinTolerance.adapter.reconcile!(reconcileRequest());
    assert.equal(Math.abs(near.deltaMicros ?? 99), AGENTIC_RECONCILIATION_TOLERANCE_MICROS);
    assert.equal(near.verdict, 'matched');

    const drifted = adapter((url) =>
      url.includes('/generation') ? { body: generationBody({ total_cost: 0.0009 }) } : { body: completionBody() });
    const far = await drifted.adapter.reconcile!(reconcileRequest());
    assert.equal(far.verdict, 'mismatched', 'a real billing disagreement must never be smoothed away');
    assert.equal(far.externalAmountMicros, 900);
    assert.equal(far.deltaMicros, 648);
  });

  it('reports unavailable rather than fabricating a match when the lookup fails', async () => {
    const { adapter: openRouter } = adapter((url) =>
      url.includes('/generation') ? { status: 404, body: {} } : { body: completionBody() });
    const reconciliation = await openRouter.reconcile!(
      reconcileRequest({ providerRequestId: 'gen-missing' }),
    );
    assert.equal(reconciliation.verdict, 'unavailable');
    assert.equal(reconciliation.externalAmountMicros, null);
    assert.match(String(reconciliation.detail), /HTTP 404/);
  });

  /**
   * The defect that lost both verdicts on the first live billed run.
   *
   * OpenRouter writes its generation record *after* the completion returns, so
   * the lookup that fired three milliseconds later got a 404 for a generation
   * that had genuinely been billed. A single-shot lookup cannot tell "not yet"
   * from "never", and the charge was left permanently unconfirmed.
   */
  it('polls past the provider\'s eventual consistency instead of giving up on the first 404', async () => {
    const waits: number[] = [];
    let generationLookups = 0;
    const { adapter: openRouter, captured } = adapter((url) => {
      if (!url.includes('/generation')) return { body: completionBody() };
      generationLookups += 1;
      // The record materializes on the third ask, exactly as it does live.
      return generationLookups < 3 ? { status: 404, body: {} } : { body: generationBody() };
    });

    const reconciliation = await openRouter.reconcile!(reconcileRequest({ maxAttempts: 5 }, waits));

    assert.equal(reconciliation.verdict, 'matched', 'a late record is still the provider\'s own evidence');
    assert.equal(reconciliation.attempts, 3, 'the polling count is reported, not inferred');
    assert.equal(reconciliation.externalAmountMicros, 252);
    assert.deepEqual(waits, [500, 1_000], 'backoff doubles, and only between attempts');
    assert.equal(captured.urls.length, 3, 'every lookup is a GET against the generation endpoint');
    assert.ok(
      captured.bodies.length === 0,
      'reconciliation must never send a request body — a POST here would be an inference call',
    );
  });

  it('stops asking at the declared bound rather than waiting forever', async () => {
    const waits: number[] = [];
    let generationLookups = 0;
    const { adapter: openRouter } = adapter((url) => {
      if (!url.includes('/generation')) return { body: completionBody() };
      generationLookups += 1;
      return { status: 404, body: {} };
    });

    const reconciliation = await openRouter.reconcile!(reconcileRequest({ maxAttempts: 4 }, waits));

    assert.equal(reconciliation.verdict, 'unavailable', 'an unconfirmable charge fails closed');
    assert.equal(reconciliation.attempts, 4);
    assert.equal(generationLookups, 4, 'the bound is a hard ceiling on provider lookups');
    // Doubling is capped, so a longer budget cannot become an unbounded wait.
    assert.deepEqual(waits, [500, 1_000, 2_000]);
    assert.match(String(reconciliation.detail), /not yet available after 4 lookup\(s\)/);
  });

  it('does not spend the polling budget on an answer that will not change', async () => {
    let generationLookups = 0;
    const { adapter: openRouter } = adapter((url) => {
      if (!url.includes('/generation')) return { body: completionBody() };
      generationLookups += 1;
      return { status: 403, body: {} };
    });

    const reconciliation = await openRouter.reconcile!(reconcileRequest({ maxAttempts: 8 }));

    assert.equal(reconciliation.verdict, 'unavailable');
    assert.equal(generationLookups, 1, 'a refusal is decided; re-asking it eight times proves nothing');
    assert.equal(reconciliation.attempts, 1);
    assert.match(String(reconciliation.detail), /HTTP 403/);
  });

  it('treats a record whose charge has not settled as not-yet rather than as zero', async () => {
    let generationLookups = 0;
    const { adapter: openRouter } = adapter((url) => {
      if (!url.includes('/generation')) return { body: completionBody() };
      generationLookups += 1;
      return generationLookups < 2
        ? { body: generationBody({ total_cost: null }) }
        : { body: generationBody() };
    });

    const reconciliation = await openRouter.reconcile!(reconcileRequest({ maxAttempts: 3 }));

    assert.equal(reconciliation.verdict, 'matched');
    assert.equal(reconciliation.attempts, 2);
    assert.equal(reconciliation.externalAmountMicros, 252, 'the settled charge, not an assumed zero');
  });

  it('never lets a cancelled reconciliation invent a verdict', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const { adapter: openRouter, captured } = adapter(() => ({ body: generationBody() }));

    const reconciliation = await openRouter.reconcile!(
      reconcileRequest({ maxAttempts: 5, signal: cancelled.signal }),
    );

    assert.equal(reconciliation.verdict, 'unavailable');
    assert.equal(reconciliation.attempts, 0);
    assert.equal(captured.urls.length, 0, 'a cancelled lookup reaches the provider zero times');
  });
});

describe('typed provider outcomes', () => {
  const cases: Array<[number, string, boolean]> = [
    [402, 'AGENTIC_PROVIDER_INSUFFICIENT_CREDIT', false],
    [429, 'AGENTIC_PROVIDER_RATE_LIMITED', false],
    [401, 'AGENTIC_PROVIDER_NOT_AUTHORIZED', false],
    [500, 'AGENTIC_PROVIDER_HTTP_ERROR', false],
  ];
  for (const [status, code, outcomeUnknown] of cases) {
    it(`classifies HTTP ${status} as ${code}`, async () => {
      const { adapter: openRouter } = adapter(() => ({ status, body: { error: { message: 'x' } } }));
      const result = await openRouter.invoke(dispatch());
      assert.equal(result.ok, false);
      assert.equal(result.failure?.code, code);
      assert.equal(
        result.failure?.outcomeUnknown,
        outcomeUnknown,
        'a refused request incurred no charge, so its outcome is known',
      );
    });
  }

  it('treats a 200 carrying an upstream error as decided, not unknown', async () => {
    const { adapter: openRouter } = adapter(() => ({ body: { error: { message: 'upstream refused', code: 400 } } }));
    const result = await openRouter.invoke(dispatch());
    assert.equal(result.failure?.code, 'AGENTIC_PROVIDER_UPSTREAM_ERROR');
    assert.equal(result.failure?.outcomeUnknown, false);
  });

  it('treats a cancelled in-flight call as an unknown outcome', async () => {
    const controller = new AbortController();
    const openRouter = createOpenRouterModelAdapter({
      baseUrl: 'https://openrouter.ai',
      apiKey: FAKE_KEY,
      allowedUpstreamProviders: UPSTREAM,
      fetchImpl: (async () => {
        controller.abort();
        throw new Error('aborted');
      }) as unknown as typeof fetch,
    });
    const result = await openRouter.invoke({ ...dispatch(), signal: controller.signal });
    assert.equal(result.failure?.code, 'AGENTIC_PROVIDER_CANCELLED_IN_FLIGHT');
    assert.equal(result.failure?.outcomeUnknown, true, 'a charge may already have occurred');
  });
});

describe('the credential never escapes', () => {
  it('is sent only as an authorization header', async () => {
    const { adapter: openRouter, captured } = adapter(() => ({ body: completionBody() }));
    await openRouter.invoke(dispatch());
    assert.equal(captured.headers[0]?.authorization, `Bearer ${FAKE_KEY}`);
    assert.ok(!JSON.stringify(captured.bodies[0]).includes(FAKE_KEY), 'never in the request body');
    assert.ok(!captured.urls[0]?.includes(FAKE_KEY), 'never in the URL');
  });

  it('is scrubbed from any diagnostic that could carry it', async () => {
    const openRouter = createOpenRouterModelAdapter({
      baseUrl: 'https://openrouter.ai',
      apiKey: FAKE_KEY,
      allowedUpstreamProviders: UPSTREAM,
      // A transport that leaks the credential into its own error message is
      // exactly the accident the redaction boundary exists to survive.
      fetchImpl: (async () => {
        throw new Error(`connect failed for Bearer ${FAKE_KEY}`);
      }) as unknown as typeof fetch,
    });
    const result = await openRouter.invoke(dispatch());
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(FAKE_KEY), 'the credential must not survive into any result');
  });
});

describe('end to end through the governed port', () => {
  function harness(responder: (url: string) => { status?: number; body: unknown }): {
    options: Parameters<typeof invokeGovernedModel>[1];
    usageStore: ReturnType<typeof createInMemoryAgenticProviderUsageStore>;
  } {
    const usageStore = createInMemoryAgenticProviderUsageStore();
    const { adapter: openRouter } = adapter(responder);
    return {
      options: {
        registry: createAgenticProviderBindingRegistry([binding()]),
        adapters: new Map<string, AgenticProviderAdapter>([[OPENROUTER_ADAPTER_ID, openRouter]]),
        usageStore,
      },
      usageStore,
    };
  }

  const request: AgenticGovernedModelRequest = {
    missionId: 'm1',
    planId: 'plan-1',
    nodeId: 'N2',
    idempotencyKey: 'm1:plan-1:N2',
    capabilityId: 'architecture.analyze',
    bindingId: 'external.openrouter.deepseek-v4-flash.judgment',
    attempt: 1,
    systemInstruction: 'Return only JSON matching the schema.',
    taskStatement: 'State claims about the admitted evidence.',
    admittedContext: [{
      contextItemId: 'ctx-1',
      sourceType: 'static_fixture',
      sourceIdentity: 'architecture-contract.json',
      scope: 'architecture_contract',
      content: 'Operator owns plan authority.',
    }],
    outputSchema: SCHEMA,
    evidenceRequirement: { minimumCitations: 1, citableContextIds: ['ctx-1'] },
    maxInputTokens: 8_000,
    maxOutputTokens: 800,
    maxTotalTokens: 8_800,
    maxCostMicros: null,
    deadlineAt: new Date(Date.now() + 120_000).toISOString(),
  };

  it('persists a provider-reported charge with matched billing evidence', async () => {
    const { options, usageStore } = harness((url) =>
      url.includes('/generation') ? { body: generationBody() } : { body: completionBody() });
    const outcome = await invokeGovernedModel(request, options);
    assert.equal(outcome.ok, true);

    const usage = outcome.usage[0];
    assert.ok(usage);
    assert.equal(usage.providerName, 'openrouter', 'the counterparty is who charged the account');
    assert.equal(usage.modelId, 'deepseek/deepseek-v4-flash');
    assert.equal(usage.mode, 'live');
    assert.equal(usage.monetaryCostMicros, 252);
    assert.equal(usage.monetaryCostSource, 'provider_reported');
    assert.equal(usage.pricingRevision, null, 'a reported charge needs no price snapshot');
    assert.equal(usage.totalTokens, 2104);
    assert.equal(usage.reconciliation.verdict, 'matched');
    assert.equal(usage.reconciliation.externalAmountMicros, 252);
    assert.equal(usage.reconciliation.upstreamProvider, 'DeepSeek');

    // The reconciliation is durable, not merely returned.
    const durable = usageStore.read(usage.providerCallKey);
    assert.equal(durable?.reconciliation.verdict, 'matched');
  });

  it('keeps the charge durable even when its billing evidence cannot be obtained', async () => {
    const { options, usageStore } = harness((url) =>
      url.includes('/generation') ? { status: 503, body: {} } : { body: completionBody() });
    const outcome = await invokeGovernedModel(request, options);
    assert.equal(outcome.ok, true, 'unconfirmed is not unrecorded');
    const usage = outcome.usage[0];
    assert.equal(usage?.monetaryCostMicros, 252, 'the charge stands on its own');
    assert.equal(usage?.reconciliation.verdict, 'unavailable');
    assert.equal(usageStore.read(usage!.providerCallKey)?.monetaryCostMicros, 252);
  });

  it('enforces the ceiling post-call and does not retry the charge', async () => {
    const { options } = harness((url) =>
      url.includes('/generation') ? { body: generationBody() } : { body: completionBody() });
    const outcome = await invokeGovernedModel({ ...request, maxCostMicros: 100 }, options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_COST_CEILING_EXCEEDED');
    assert.equal(outcome.usage.length, 1, 'a breached ceiling must not buy a second call');
    assert.equal(outcome.usage[0]?.monetaryCostMicros, 252, 'the real charge is recorded, not the bound');
  });

  it('never purchases a recorded charge twice', async () => {
    let completions = 0;
    const { options } = harness((url) => {
      if (url.includes('/generation')) return { body: generationBody() };
      completions += 1;
      return { body: completionBody() };
    });
    const first = await invokeGovernedModel(request, options);
    assert.equal(first.ok, true);
    const second = await invokeGovernedModel(request, options);
    assert.equal(second.failure?.code, 'AGENTIC_PROVIDER_ALREADY_INVOKED');
    assert.equal(second.reconciliationRequired, true);
    assert.equal(completions, 1, 'a replay must never issue a second billed call');
  });

  it('records and reconciles a charge whose document was malformed', async () => {
    // The failure mode that broke the first live acceptance run. Provider
    // invocation and document acceptance are two separate facts: this call was
    // paid for and produced an unusable answer, so the node must fail *and* the
    // money must be both recorded and independently verified.
    let generationLookups = 0;
    const { options, usageStore } = harness((url) => {
      if (url.includes('/generation')) {
        generationLookups += 1;
        return { body: generationBody() };
      }
      // A response truncated mid-string — exactly what a length-capped
      // completion produces, and what the live run actually received.
      return { body: completionBody({ choices: [{ message: { content: '{"claims":[{"claimId":"c1","stat' }, finish_reason: 'length' }] }) };
    });

    const outcome = await invokeGovernedModel(request, options);
    assert.equal(outcome.ok, false, 'a malformed document must still fail the node');
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_OUTPUT_NOT_JSON');
    assert.equal(outcome.structuredOutput, null);

    const usage = outcome.usage[0];
    assert.ok(usage, 'a paid call must leave a durable usage record even when it failed');
    // Money and usage survive the document rejection.
    assert.equal(usage.monetaryCostMicros, 252);
    assert.equal(usage.monetaryCostSource, 'provider_reported');
    assert.equal(usage.inputTokens, 1364);
    assert.equal(usage.outputTokens, 740);
    assert.equal(usage.finishReason, 'length', 'the truncation cause is preserved');
    assert.equal(usage.responseHash, null, 'no document was accepted, so none is hashed');
    assert.ok(usage.rawResponseHash, 'what the provider actually returned is still attested');

    // The charge is verified against the provider's own record.
    assert.equal(generationLookups, 1, 'a billed call must be reconciled even after a malformed document');
    assert.equal(usage.reconciliation.verdict, 'matched');
    assert.equal(usage.reconciliation.externalAmountMicros, 252);
    assert.equal(usageStore.read(usage.providerCallKey)?.reconciliation.verdict, 'matched');
  });

  it('does not seek billing evidence for a call that was never charged', async () => {
    // A transport failure incurs nothing, so there is nothing to reconcile and
    // no generation id to look one up by.
    let generationLookups = 0;
    const { options } = harness((url) => {
      if (url.includes('/generation')) {
        generationLookups += 1;
        return { body: generationBody() };
      }
      return { status: 402, body: { error: { message: 'insufficient credit' } } };
    });
    const outcome = await invokeGovernedModel(request, options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.usage[0]?.monetaryCostMicros, null);
    assert.equal(generationLookups, 0);
    assert.equal(outcome.usage[0]?.reconciliation.verdict, 'not_attempted');
  });

  it('persists no credential, prompt, or reasoning alongside the charge', async () => {
    const { options } = harness((url) =>
      url.includes('/generation') ? { body: generationBody() } : { body: completionBody() });
    const outcome = await invokeGovernedModel(request, options);
    const serialized = JSON.stringify(outcome.usage[0]);
    assert.ok(!serialized.includes(FAKE_KEY));
    assert.doesNotMatch(serialized, /Bearer /i);
    assert.doesNotMatch(serialized, /State claims about the admitted evidence/);
    assert.doesNotMatch(serialized, /thinking|reasoning_content/i);
  });

  /**
   * Recovering a charge whose evidence the inline attempt could not obtain.
   *
   * This is the exact live failure: the completion succeeded, the charge and its
   * generation id became durable, and every inline lookup raced the provider's
   * bookkeeping and lost. The money is recorded and unconfirmed, the mission
   * cannot be replayed to try again, and the only correct move is to ask the
   * provider later — from durable state, without buying anything.
   */
  describe('standalone reconciliation over durable charges', () => {
    /** A charge recorded live, whose inline reconciliation exhausted its budget. */
    async function unconfirmedCharge(): Promise<{
      readonly usageStore: ReturnType<typeof createInMemoryAgenticProviderUsageStore>;
      readonly providerCallKey: string;
      readonly completions: () => number;
      readonly generationLookups: () => number;
      readonly recordFound: () => void;
      readonly registry: ReturnType<typeof createAgenticProviderBindingRegistry>;
      readonly adapters: ReadonlyMap<string, AgenticProviderAdapter>;
    }> {
      let completions = 0;
      let generationLookups = 0;
      let recordExists = false;
      const usageStore = createInMemoryAgenticProviderUsageStore();
      const { adapter: openRouter } = adapter((url) => {
        if (url.includes('/generation')) {
          generationLookups += 1;
          return recordExists ? { body: generationBody() } : { status: 404, body: {} };
        }
        completions += 1;
        return { body: completionBody() };
      });
      const registry = createAgenticProviderBindingRegistry([binding()]);
      const adapters = new Map<string, AgenticProviderAdapter>([[OPENROUTER_ADAPTER_ID, openRouter]]);

      const outcome = await invokeGovernedModel(request, {
        registry,
        adapters,
        usageStore,
        reconciliationWait: async () => {},
      });
      assert.equal(outcome.ok, true);
      const usage = outcome.usage[0];
      assert.ok(usage);
      assert.equal(usage.monetaryCostMicros, 252, 'the charge is real and durable');
      assert.equal(usage.reconciliation.verdict, 'unavailable', 'the inline attempt lost the race');
      assert.ok(usage.providerRequestId, 'the generation id must survive for a later lookup');

      const inlineLookups = generationLookups;
      generationLookups = 0;
      assert.ok(inlineLookups > 0);
      return {
        usageStore,
        providerCallKey: usage.providerCallKey,
        completions: () => completions,
        generationLookups: () => generationLookups,
        recordFound: () => {
          recordExists = true;
        },
        registry,
        adapters,
      };
    }

    it('confirms a charge the inline attempt could not, without buying anything', async () => {
      const charge = await unconfirmedCharge();
      charge.recordFound();

      const summary = await reconcileRecordedCharges(
        [charge.usageStore.read(charge.providerCallKey)!],
        {
          registry: charge.registry,
          adapters: charge.adapters,
          usageStore: charge.usageStore,
          wait: async () => {},
        },
      );

      assert.equal(summary.verdict, 'matched');
      assert.equal(summary.chargesConsidered, 1);
      assert.equal(summary.chargesConfirmed, 1);
      assert.equal(summary.chargesUnconfirmed, 0);
      assert.equal(summary.lookupAttempts, 1, 'the polling count is reported');
      assert.equal(summary.inferenceCallsIssued, 0);
      assert.equal(charge.completions(), 1, 'reconciliation must never issue a second inference call');

      // Durable, not merely returned — a later reader sees the confirmation.
      const durable = charge.usageStore.read(charge.providerCallKey);
      assert.equal(durable?.reconciliation.verdict, 'matched');
      assert.equal(durable?.reconciliation.externalAmountMicros, 252);
      assert.equal(durable?.monetaryCostMicros, 252, 'the recorded charge is unchanged');
      assert.equal(durable?.providerRequestId, 'gen-abc123', 'provider identity is preserved');
      assert.equal(durable?.totalTokens, 2104, 'token evidence is preserved');
      assert.ok(durable?.rawResponseHash, 'output hashes are preserved');
    });

    it('re-running it costs nothing and cannot re-purchase a call', async () => {
      const charge = await unconfirmedCharge();
      charge.recordFound();
      const options = {
        registry: charge.registry,
        adapters: charge.adapters,
        usageStore: charge.usageStore,
        wait: async () => {},
      };

      const first = await reconcileRecordedCharges(
        [charge.usageStore.read(charge.providerCallKey)!], options);
      const lookupsAfterFirst = charge.generationLookups();
      // The restart: the same pass, over the same durable state, from scratch.
      const second = await reconcileRecordedCharges(
        [charge.usageStore.read(charge.providerCallKey)!], options);

      assert.equal(first.verdict, 'matched');
      assert.equal(second.verdict, 'matched', 'a restart reaches the same conclusion');
      assert.equal(second.outcomes[0]?.alreadySettled, true, 'a settled charge is not re-read');
      assert.equal(second.lookupAttempts, 0, 'nothing is asked twice once it is answered');
      assert.equal(charge.generationLookups(), lookupsAfterFirst);
      assert.equal(charge.completions(), 1, 'no restart may cause a second charge');
    });

    it('leaves an unconfirmable charge unconfirmed rather than assuming it was right', async () => {
      const charge = await unconfirmedCharge();
      // The record never materializes.
      const summary = await reconcileRecordedCharges(
        [charge.usageStore.read(charge.providerCallKey)!],
        {
          registry: charge.registry,
          adapters: charge.adapters,
          usageStore: charge.usageStore,
          maxAttempts: 3,
          wait: async () => {},
        },
      );

      assert.equal(summary.verdict, 'unavailable', 'fail closed: no evidence is not a match');
      assert.equal(summary.chargesConfirmed, 0);
      assert.equal(summary.chargesUnconfirmed, 1);
      assert.equal(summary.lookupAttempts, 3, 'bounded, and the bound is what was asked for');
      assert.equal(charge.completions(), 1);
      assert.equal(
        charge.usageStore.read(charge.providerCallKey)?.monetaryCostMicros,
        252,
        'an unconfirmed charge is still a recorded charge',
      );
    });

    it('never polls a real billing disagreement away', async () => {
      const charge = await unconfirmedCharge();
      charge.usageStore.recordReconciliation(charge.providerCallKey, {
        evidenceType: 'provider_generation_lookup',
        verdict: 'mismatched',
        attempts: 1,
        externalAmountMicros: 900,
        deltaMicros: 648,
        upstreamProvider: 'DeepSeek',
        upstreamRequestId: 'upstream-xyz',
        upstreamInferenceCostMicros: 190,
        detail: 'The provider\'s own record differs from the recorded charge by 648 micros.',
        checkedAt: new Date().toISOString(),
      });
      charge.recordFound();

      const summary = await reconcileRecordedCharges(
        [charge.usageStore.read(charge.providerCallKey)!],
        {
          registry: charge.registry,
          adapters: charge.adapters,
          usageStore: charge.usageStore,
          wait: async () => {},
        },
      );

      assert.equal(summary.verdict, 'mismatched', 'a disagreement is escalated, never retried into a match');
      assert.equal(summary.lookupAttempts, 0);
      assert.equal(charge.generationLookups(), 0);
    });

    it('reports a charge whose binding is gone as unconfirmable, not as fine', async () => {
      const charge = await unconfirmedCharge();
      const summary = await reconcileRecordedCharges(
        [charge.usageStore.read(charge.providerCallKey)!],
        {
          registry: createAgenticProviderBindingRegistry([]),
          adapters: charge.adapters,
          usageStore: charge.usageStore,
          wait: async () => {},
        },
      );
      assert.equal(summary.verdict, 'unavailable');
      assert.equal(summary.lookupAttempts, 0);
      assert.match(String(summary.outcomes[0]?.reconciliation.detail), /no longer registered/);
    });

    it('considers only calls that actually cost money', async () => {
      const charge = await unconfirmedCharge();
      const record = charge.usageStore.read(charge.providerCallKey)!;
      const summary = await reconcileRecordedCharges(
        [{ ...record, monetaryCostMicros: null, monetaryCostSource: 'unpriced_local_compute' }],
        {
          registry: charge.registry,
          adapters: charge.adapters,
          usageStore: charge.usageStore,
          wait: async () => {},
        },
      );
      assert.equal(summary.chargesConsidered, 0, 'an unbilled call is not a charge');
      assert.equal(summary.verdict, 'not_attempted');
      assert.equal(charge.generationLookups(), 0);
    });
  });
});
