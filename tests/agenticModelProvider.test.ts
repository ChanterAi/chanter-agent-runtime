/**
 * Governed provider-backed model execution — contract tests.
 *
 * Every test here pins one property that separates "a model participated" from
 * "a model gained authority": bounds are enforced before the provider is
 * dispatched, usage is measured rather than inferred, an unknown outcome is
 * never retried, and a durably recorded call is never purchased twice.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AGENTIC_MODEL_PROVIDER_CONTRACT_VERSION,
  composeAgenticModelPrompt,
  collectCitations,
  createAgenticProviderBindingRegistry,
  createInMemoryAgenticProviderUsageStore,
  createProviderCallKey,
  invokeGovernedModel,
  resolveProviderCost,
  type AgenticGovernedModelRequest,
  type AgenticProviderAdapter,
  type AgenticProviderBinding,
} from '../src/agenticModelProvider.js';
import { createAgenticModelWorker } from '../src/agenticModelWorker.js';
import {
  createSimulatedModelAdapter,
  SIMULATED_ADAPTER_ID,
  type SimulatedProviderBehaviour,
} from '../src/adapters/simulatedModelAdapter.js';
import { createOllamaModelAdapter } from '../src/adapters/ollamaModelAdapter.js';
import {
  createAgenticWorkerRegistry,
  createInMemoryAgenticNodeRecordStore,
  executeAgenticNode,
  type AgenticNodeRequest,
} from '../src/agenticNode.js';
import { agenticSchemaToJsonSchema, type AgenticOutputSchema } from '../src/agenticNodeSchema.js';
import type { JsonValue } from '../src/types.js';

const CLAIM_SCHEMA: AgenticOutputSchema = {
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

const VALID_DOCUMENT: JsonValue = {
  claims: [{
    claimId: 'arch-1',
    statement: 'Operator owns plan authority.',
    confidence: 'high',
    evidenceRefs: ['ctx-1'],
  }],
};

/** Priced so a monetary ceiling is genuinely enforceable against it. */
function pricedBinding(overrides: Partial<AgenticProviderBinding> = {}): AgenticProviderBinding {
  return {
    bindingId: 'sim-primary',
    providerName: 'simulator',
    adapterId: SIMULATED_ADAPTER_ID,
    modelId: 'sim-model-a',
    enabled: true,
    structuredOutputMode: 'json_schema',
    maxContextTokens: 8_000,
    maxOutputTokens: 512,
    timeoutMs: 5_000,
    pricing: {
      costMode: 'local_price_snapshot',
      pricingRevision: 'chanter.price-snapshot.test.v1',
      inputMicrosPerMillionTokens: 3_000_000,
      outputMicrosPerMillionTokens: 15_000_000,
      unpricedReason: null,
    },
    retryPolicy: { maxAttempts: 1, fallbackOnRateLimit: true },
    fallbackBindingId: null,
    dataHandlingClass: 'local_process_only',
    mode: 'test',
    ...overrides,
  };
}

function request(overrides: Partial<AgenticGovernedModelRequest> = {}): AgenticGovernedModelRequest {
  return {
    missionId: 'm1',
    planId: 'plan-1',
    nodeId: 'N2',
    idempotencyKey: 'm1:plan-1:N2',
    capabilityId: 'architecture.analyze',
    bindingId: 'sim-primary',
    attempt: 1,
    systemInstruction: 'You return only JSON matching the schema.',
    taskStatement: 'State claims about the admitted evidence.',
    admittedContext: [{
      contextItemId: 'ctx-1',
      sourceType: 'static_fixture',
      sourceIdentity: 'architecture_contract',
      scope: 'architecture_contract',
      content: 'Operator owns plan authority.',
    }],
    outputSchema: CLAIM_SCHEMA,
    evidenceRequirement: { minimumCitations: 1, citableContextIds: ['ctx-1'] },
    maxInputTokens: 4_000,
    maxOutputTokens: 512,
    maxTotalTokens: 4_512,
    maxCostMicros: 1_000_000,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

function harness(
  behaviours: Record<string, SimulatedProviderBehaviour>,
  bindings: readonly AgenticProviderBinding[] = [pricedBinding()],
): {
  options: Parameters<typeof invokeGovernedModel>[1];
  dispatches: string[];
  usageStore: ReturnType<typeof createInMemoryAgenticProviderUsageStore>;
} {
  const dispatches: string[] = [];
  const usageStore = createInMemoryAgenticProviderUsageStore();
  const adapter = createSimulatedModelAdapter({
    behaviours,
    onDispatch: (bindingId) => dispatches.push(bindingId),
  });
  return {
    options: {
      registry: createAgenticProviderBindingRegistry(bindings),
      adapters: new Map<string, AgenticProviderAdapter>([[SIMULATED_ADAPTER_ID, adapter]]),
      usageStore,
    },
    dispatches,
    usageStore,
  };
}

const SUCCESS: SimulatedProviderBehaviour = {
  kind: 'succeed',
  document: VALID_DOCUMENT,
  inputTokens: 120,
  outputTokens: 40,
};

describe('provider binding registry', () => {
  it('refuses a binding that computes cost locally without a versioned price snapshot', () => {
    assert.throws(
      () => createAgenticProviderBindingRegistry([pricedBinding({
        pricing: {
          costMode: 'local_price_snapshot',
          pricingRevision: null,
          inputMicrosPerMillionTokens: 1,
          outputMicrosPerMillionTokens: 1,
          unpricedReason: null,
        },
      })]),
      /versioned price snapshot/,
    );
  });

  it('refuses a binding that reports no cost without stating why', () => {
    assert.throws(
      () => createAgenticProviderBindingRegistry([pricedBinding({
        pricing: {
          costMode: 'unpriced_local_compute',
          pricingRevision: null,
          inputMicrosPerMillionTokens: null,
          outputMicrosPerMillionTokens: null,
          unpricedReason: null,
        },
      })]),
      /states no reason/,
    );
  });

  it('refuses a fallback naming an unregistered binding', () => {
    assert.throws(
      () => createAgenticProviderBindingRegistry([pricedBinding({ fallbackBindingId: 'nope' })]),
      /unregistered binding/,
    );
  });

  it('refuses a cyclic fallback chain', () => {
    assert.throws(
      () => createAgenticProviderBindingRegistry([
        pricedBinding({ bindingId: 'a', fallbackBindingId: 'b' }),
        pricedBinding({ bindingId: 'b', fallbackBindingId: 'a' }),
      ]),
      /cyclic fallback chain/,
    );
  });
});

describe('pre-dispatch refusals cost nothing', () => {
  it('refuses an unregistered binding before any provider call', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    const outcome = await invokeGovernedModel(request({ bindingId: 'never-registered' }), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_BINDING_UNREGISTERED');
    assert.deepEqual(dispatches, []);
    assert.deepEqual(outcome.usage, []);
  });

  it('refuses a disabled binding before any provider call', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS }, [pricedBinding({ enabled: false })]);
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_BINDING_DISABLED');
    assert.deepEqual(dispatches, []);
  });

  it('keeps the provider call count at zero when the cost ceiling is insufficient', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    // Worst case here is 4000 input + 512 output at the snapshot rates.
    const outcome = await invokeGovernedModel(request({ maxCostMicros: 1 }), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_COST_CEILING_INSUFFICIENT');
    assert.deepEqual(dispatches, [], 'no provider call may be dispatched under an insufficient ceiling');
    assert.deepEqual(outcome.usage, []);
  });

  it('refuses a monetary ceiling against a binding whose cost cannot be measured', async () => {
    const unpriced = pricedBinding({
      pricing: {
        costMode: 'unpriced_local_compute',
        pricingRevision: null,
        inputMicrosPerMillionTokens: null,
        outputMicrosPerMillionTokens: null,
        unpricedReason: 'Local inference is not billed by a provider.',
      },
    });
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS }, [unpriced]);
    const outcome = await invokeGovernedModel(request({ maxCostMicros: 5_000 }), options);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_COST_CEILING_UNENFORCEABLE');
    assert.deepEqual(dispatches, []);
  });

  it('refuses an oversized prompt before dispatch', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    const outcome = await invokeGovernedModel(request({ maxInputTokens: 4, maxCostMicros: null }), options);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_PROMPT_TOO_LARGE');
    assert.deepEqual(dispatches, []);
  });

  it('reports zero calls when cancelled before dispatch', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    const controller = new AbortController();
    controller.abort();
    const outcome = await invokeGovernedModel(request({ signal: controller.signal }), options);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_CANCELLED_BEFORE_DISPATCH');
    assert.deepEqual(dispatches, []);
  });
});

describe('measured usage and post-call bounds', () => {
  it('records measured tokens and a priced cost derived from the versioned snapshot', async () => {
    const { options } = harness({ 'sim-primary': SUCCESS });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, true);
    const usage = outcome.usage[0];
    assert.ok(usage);
    assert.equal(usage.schemaVersion, AGENTIC_MODEL_PROVIDER_CONTRACT_VERSION);
    assert.equal(usage.inputTokens, 120);
    assert.equal(usage.outputTokens, 40);
    assert.equal(usage.totalTokens, 160);
    // ceil((120*3e6 + 40*15e6) / 1e6) == 960
    assert.equal(usage.monetaryCostMicros, 960);
    assert.equal(usage.monetaryCostSource, 'local_price_snapshot');
    assert.equal(usage.pricingRevision, 'chanter.price-snapshot.test.v1');
    assert.equal(usage.finishReason, 'stop');
    assert.equal(usage.fallbackDecision, 'not_required');
    assert.deepEqual([...usage.evidenceReferencesCited], ['ctx-1']);
  });

  it('fails closed when the provider reports no usage', async () => {
    const { options } = harness({ 'sim-primary': { kind: 'usage_missing', document: VALID_DOCUMENT } });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_USAGE_NOT_REPORTED');
    assert.equal(outcome.usage[0]?.monetaryCostMicros, null);
  });

  it('records a token breach without making a second call', async () => {
    const { options, dispatches } = harness({
      'sim-primary': { kind: 'token_overrun', document: VALID_DOCUMENT, inputTokens: 120, outputTokens: 9_000 },
    });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_TOKEN_BOUND_EXCEEDED');
    assert.equal(dispatches.length, 1, 'a breach must not trigger a retry');
    assert.equal(outcome.usage[0]?.outputTokens, 9_000, 'the real measured usage is recorded, not the bound');
  });

  it('enforces a provider-reported charge against the ceiling after the call', async () => {
    // A provider-reported charge has no worst case to evaluate up front — the
    // number does not exist until the provider states it — so this is the mode
    // in which a post-call breach is genuinely reachable.
    const reported = pricedBinding({
      pricing: {
        costMode: 'provider_reported',
        pricingRevision: null,
        inputMicrosPerMillionTokens: null,
        outputMicrosPerMillionTokens: null,
        unpricedReason: null,
      },
    });
    const { options, dispatches } = harness(
      {
        'sim-primary': {
          kind: 'succeed',
          document: VALID_DOCUMENT,
          inputTokens: 120,
          outputTokens: 40,
          monetaryCostMicros: 25_000,
        },
      },
      [reported],
    );
    const outcome = await invokeGovernedModel(request({ maxCostMicros: 16_000 }), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_COST_CEILING_EXCEEDED');
    assert.equal(dispatches.length, 1, 'a breach must not trigger a retry');
    assert.equal(outcome.usage[0]?.monetaryCostMicros, 25_000);
    assert.equal(outcome.usage[0]?.monetaryCostSource, 'provider_reported');
  });

  it('accepts a provider-reported charge that stays inside the ceiling', async () => {
    const reported = pricedBinding({
      pricing: {
        costMode: 'provider_reported',
        pricingRevision: null,
        inputMicrosPerMillionTokens: null,
        outputMicrosPerMillionTokens: null,
        unpricedReason: null,
      },
    });
    const { options } = harness(
      {
        'sim-primary': {
          kind: 'succeed',
          document: VALID_DOCUMENT,
          inputTokens: 120,
          outputTokens: 40,
          monetaryCostMicros: 900,
        },
      },
      [reported],
    );
    const outcome = await invokeGovernedModel(request({ maxCostMicros: 16_000 }), options);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.usage[0]?.monetaryCostMicros, 900);
    assert.equal(outcome.usage[0]?.monetaryCostSource, 'provider_reported');
  });

  it('reports a provider that promises a charge but states none as not measured', async () => {
    const reported = pricedBinding({
      pricing: {
        costMode: 'provider_reported',
        pricingRevision: null,
        inputMicrosPerMillionTokens: null,
        outputMicrosPerMillionTokens: null,
        unpricedReason: null,
      },
    });
    const { options } = harness({ 'sim-primary': SUCCESS }, [reported]);
    const outcome = await invokeGovernedModel(request({ maxCostMicros: null }), options);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.usage[0]?.monetaryCostMicros, null);
    assert.equal(outcome.usage[0]?.monetaryCostSource, 'not_measured');
  });

  it('reports unpriced local compute as null with a stated reason, never as zero', () => {
    const cost = resolveProviderCost(
      pricedBinding({
        pricing: {
          costMode: 'unpriced_local_compute',
          pricingRevision: null,
          inputMicrosPerMillionTokens: null,
          outputMicrosPerMillionTokens: null,
          unpricedReason: 'Local inference is not billed by a provider.',
        },
      }),
      { inputTokens: 100, outputTokens: 50 },
      null,
    );
    assert.equal(cost.monetaryCostMicros, null);
    assert.equal(cost.source, 'unpriced_local_compute');
    assert.match(cost.unavailableReason ?? '', /not billed/);
  });
});

describe('malformed output is never silently accepted', () => {
  it('refuses a document that is not JSON', async () => {
    const { options } = harness({ 'sim-primary': { kind: 'malformed_json', inputTokens: 10, outputTokens: 5 } });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_OUTPUT_NOT_JSON');
    assert.equal(outcome.structuredOutput, null);
  });

  it('refuses a document that violates the closed output schema', async () => {
    const { options } = harness({
      'sim-primary': {
        kind: 'schema_violation',
        document: { claims: [{ claimId: 'x', statement: 'y', confidence: 'certain', evidenceRefs: ['ctx-1'] }] },
        inputTokens: 10,
        outputTokens: 5,
      },
    });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_OUTPUT_SCHEMA_VIOLATION');
    assert.equal(outcome.structuredOutput, null);
  });

  it('refuses an undeclared field even when every declared field is valid', async () => {
    const { options } = harness({
      'sim-primary': {
        kind: 'schema_violation',
        document: {
          claims: [{ claimId: 'x', statement: 'y', confidence: 'high', evidenceRefs: ['ctx-1'] }],
          extraAuthority: 'markMissionComplete',
        },
        inputTokens: 10,
        outputTokens: 5,
      },
    });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_OUTPUT_SCHEMA_VIOLATION');
  });

  it('never falls back after malformed output', async () => {
    const { options, dispatches } = harness(
      {
        'sim-primary': { kind: 'malformed_json', inputTokens: 10, outputTokens: 5 },
        'sim-fallback': SUCCESS,
      },
      [
        pricedBinding({ fallbackBindingId: 'sim-fallback' }),
        pricedBinding({ bindingId: 'sim-fallback', modelId: 'sim-model-b' }),
      ],
    );
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.deepEqual(dispatches, ['sim-primary'], 'a malformed document is not a transport failure');
  });
});

describe('deterministic fallback', () => {
  const chain: readonly AgenticProviderBinding[] = [
    pricedBinding({ bindingId: 'sim-primary', fallbackBindingId: 'sim-fallback' }),
    pricedBinding({ bindingId: 'sim-fallback', modelId: 'sim-model-b' }),
  ];

  it('uses the declared fallback when the primary transport never established', async () => {
    const { options, dispatches } = harness(
      { 'sim-primary': { kind: 'unavailable' }, 'sim-fallback': SUCCESS },
      chain,
    );
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, true);
    assert.deepEqual(dispatches, ['sim-primary', 'sim-fallback']);
    assert.equal(outcome.usage.length, 2);
    assert.equal(outcome.usage[1]?.fallbackDecision, 'fallback_used');
    assert.equal(outcome.usage[1]?.fallbackFromBindingId, 'sim-primary');
  });

  it('never falls back from an unknown outcome and demands reconciliation', async () => {
    const { options, dispatches } = harness(
      { 'sim-primary': { kind: 'timeout' }, 'sim-fallback': SUCCESS },
      chain,
    );
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reconciliationRequired, true);
    assert.deepEqual(dispatches, ['sim-primary'], 'an unknown outcome may not be answered by a second charge');
  });

  it('declines a rate-limit fallback when policy forbids it', async () => {
    const { options, dispatches } = harness(
      { 'sim-primary': { kind: 'rate_limited' }, 'sim-fallback': SUCCESS },
      [
        pricedBinding({
          bindingId: 'sim-primary',
          fallbackBindingId: 'sim-fallback',
          retryPolicy: { maxAttempts: 1, fallbackOnRateLimit: false },
        }),
        pricedBinding({ bindingId: 'sim-fallback', modelId: 'sim-model-b' }),
      ],
    );
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.deepEqual(dispatches, ['sim-primary']);
  });

  it('fails closed when no eligible fallback remains', async () => {
    const { options } = harness({ 'sim-primary': { kind: 'unavailable' } });
    const outcome = await invokeGovernedModel(request(), options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.kind, 'provider_unavailable');
    assert.equal(outcome.reconciliationRequired, false);
  });

  it('cannot let a fallback exceed the original token, cost, or deadline bounds', async () => {
    const { options } = harness(
      {
        'sim-primary': { kind: 'unavailable' },
        'sim-fallback': { kind: 'token_overrun', document: VALID_DOCUMENT, inputTokens: 120, outputTokens: 9_000 },
      },
      chain,
    );
    const bounded = request();
    const outcome = await invokeGovernedModel(bounded, options);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.failure?.code, 'AGENTIC_PROVIDER_TOKEN_BOUND_EXCEEDED');
    // The fallback was judged against the same numbers the primary was.
    assert.equal(outcome.usage[1]?.bindingId, 'sim-fallback');
    assert.equal(outcome.usage[1]?.outputTokens, 9_000);
  });
});

describe('durable provider outcomes are never purchased twice', () => {
  it('refuses to re-request a call that is already durably recorded', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    const first = await invokeGovernedModel(request(), options);
    assert.equal(first.ok, true);
    assert.equal(dispatches.length, 1);

    const second = await invokeGovernedModel(request(), options);
    assert.equal(second.ok, false);
    assert.equal(second.failure?.code, 'AGENTIC_PROVIDER_ALREADY_INVOKED');
    assert.equal(second.reconciliationRequired, true);
    assert.equal(dispatches.length, 1, 'the provider must not be dispatched a second time');
  });

  it('replays a recorded failure instead of re-attempting it', async () => {
    const { options, dispatches } = harness({ 'sim-primary': { kind: 'http_error', status: 500 } });
    await invokeGovernedModel(request(), options);
    const again = await invokeGovernedModel(request(), options);
    assert.equal(again.failure?.code, 'AGENTIC_PROVIDER_HTTP_ERROR');
    assert.equal(dispatches.length, 1);
  });

  it('records the provider outcome before the caller can observe it', async () => {
    const { options, usageStore } = harness({ 'sim-primary': SUCCESS });
    const key = createProviderCallKey('m1:plan-1:N2', 'sim-primary');
    let recordedAtInjection: boolean | null = null;
    await invokeGovernedModel(request(), {
      ...options,
      failureInjector: (boundary) => {
        if (boundary === 'after_provider_recorded') {
          recordedAtInjection = usageStore.read(key) !== null;
        }
      },
    });
    assert.equal(recordedAtInjection, true, 'the usage record must be durable before the worker returns');
  });

  it('keys a call by node identity and binding, so a fallback is a distinct call', () => {
    assert.equal(createProviderCallKey('m1:plan-1:N2', 'a'), 'm1:plan-1:N2::a');
    assert.notEqual(
      createProviderCallKey('m1:plan-1:N2', 'a'),
      createProviderCallKey('m1:plan-1:N2', 'b'),
    );
  });
});

describe('no credential or hidden reasoning reaches a durable record', () => {
  it('persists only hashes, usage, and citations', async () => {
    const { options } = harness({ 'sim-primary': SUCCESS });
    const outcome = await invokeGovernedModel(request(), options);
    const serialized = JSON.stringify(outcome.usage[0]);
    assert.doesNotMatch(serialized, /Bearer /i);
    assert.doesNotMatch(serialized, /authorization/i);
    assert.doesNotMatch(serialized, /api[_-]?key/i);
    // The prompt text itself is never a field of the record; only its digest.
    assert.doesNotMatch(serialized, /State claims about the admitted evidence/);
    assert.match(String(outcome.usage[0]?.requestHash), /^[0-9a-f]{64}$/);
    assert.match(String(outcome.usage[0]?.rawResponseHash), /^[0-9a-f]{64}$/);
    assert.match(String(outcome.usage[0]?.responseHash), /^[0-9a-f]{64}$/);
  });
});

describe('prompt assembly admits only admitted context', () => {
  it('fences each admitted item under the exact id the model must cite', () => {
    const prompt = composeAgenticModelPrompt(request());
    assert.match(prompt.userInput, /CONTEXT_ID: ctx-1/);
    assert.match(prompt.userInput, /Operator owns plan authority\./);
    assert.doesNotMatch(prompt.userInput, /ctx-never-admitted/);
  });

  it('collects every cited reference, including ones that were never admitted', () => {
    const cited = collectCitations({
      claims: [
        { claimId: 'a', evidenceRefs: ['ctx-1'] },
        { claimId: 'b', evidenceRefs: ['ctx-never-admitted'] },
      ],
    } as JsonValue);
    assert.deepEqual([...cited], ['ctx-1', 'ctx-never-admitted']);
  });
});

describe('json schema projection', () => {
  it('closes every object against undeclared fields', () => {
    const projected = agenticSchemaToJsonSchema(CLAIM_SCHEMA) as Record<string, JsonValue>;
    assert.equal(projected.type, 'object');
    assert.equal(projected.additionalProperties, false);
    assert.deepEqual(projected.required, ['claims']);
  });
});

describe('ollama adapter configuration', () => {
  it('refuses a base URL carrying a path, query, or fragment', () => {
    assert.throws(() => createOllamaModelAdapter({ baseUrl: 'http://127.0.0.1:11434/api' }), /origin with no path/);
    assert.throws(() => createOllamaModelAdapter({ baseUrl: 'http://127.0.0.1:11434/?x=1' }), /origin with no path/);
  });

  it('refuses a non-http scheme', () => {
    assert.throws(() => createOllamaModelAdapter({ baseUrl: 'file://localhost' }), /must be http or https/);
  });

  it('never requests the hidden reasoning channel', async () => {
    let body: Record<string, unknown> = {};
    const adapter = createOllamaModelAdapter({
      baseUrl: 'http://127.0.0.1:11434',
      fetchImpl: (async (_url: string, init: { body: string }) => {
        body = JSON.parse(init.body) as Record<string, unknown>;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            message: { content: JSON.stringify(VALID_DOCUMENT) },
            done_reason: 'stop',
            prompt_eval_count: 11,
            eval_count: 7,
          }),
        };
      }) as unknown as typeof fetch,
    });
    const result = await adapter.invoke({
      binding: pricedBinding({ adapterId: 'ollama.chat.v1' }),
      systemInstruction: 'sys',
      userInput: 'user',
      jsonSchema: agenticSchemaToJsonSchema(CLAIM_SCHEMA),
      maxOutputTokens: 256,
      timeoutMs: 1_000,
      signal: new AbortController().signal,
    });
    assert.equal(body.think, false, 'hidden reasoning must never be requested');
    assert.equal(body.stream, false);
    assert.equal(result.inputTokens, 11);
    assert.equal(result.outputTokens, 7);
    assert.equal(result.providerRequestId, null);
  });
});

describe('the model worker inside the bounded node contract', () => {
  const nodeRequest = (overrides: Partial<AgenticNodeRequest> = {}): AgenticNodeRequest => ({
    identity: { missionId: 'm1', planId: 'plan-1', nodeId: 'N2', traceId: 't1' },
    capability: {
      capabilityId: 'architecture.analyze',
      workerKind: 'model_worker',
      riskClass: 'read_only',
      verifiability: 'evidence_verifiable',
      sideEffectClass: 'none',
      allowedTools: [],
      outputSchema: CLAIM_SCHEMA,
      evidencePolicy: { minimumItems: 1, requireAcceptedContextReference: true },
    },
    input: { contextBundleId: 'ctxb-1' },
    budget: { maxToolCalls: 0, maxModelCalls: 2, maxDurationMs: 60_000, maxTokens: 4_512, maxCostMicros: null },
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    idempotencyKey: 'm1:plan-1:N2',
    acceptedContextIds: ['ctx-1'],
    ...overrides,
  });

  function modelWorker(
    behaviours: Record<string, SimulatedProviderBehaviour>,
    bindings: readonly AgenticProviderBinding[] = [pricedBinding()],
  ): { worker: ReturnType<typeof createAgenticModelWorker>; dispatches: string[] } {
    const { options, dispatches } = harness(behaviours, bindings);
    return {
      worker: createAgenticModelWorker({
        workerId: 'test.model-worker',
        capabilityId: 'architecture.analyze',
        bindingId: 'sim-primary',
        systemInstruction: 'You return only JSON matching the schema.',
        taskStatement: 'State claims about the admitted evidence.',
        outputSchema: CLAIM_SCHEMA,
        maxTotalTokens: 4_512,
        maxCostMicros: null,
        admittedContext: () => [{
          contextItemId: 'ctx-1',
          sourceType: 'static_fixture',
          sourceIdentity: 'architecture_contract',
          scope: 'architecture_contract',
          content: 'Operator owns plan authority.',
        }],
        provider: options,
      }),
      dispatches,
    };
  }

  it('produces a schema-valid output whose evidence cites only admitted context', async () => {
    const { worker } = modelWorker({ 'sim-primary': SUCCESS });
    const result = await executeAgenticNode(nodeRequest(), {
      workers: createAgenticWorkerRegistry([worker]),
      recordStore: createInMemoryAgenticNodeRecordStore(),
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.cost.modelCalls, 1);
    assert.equal(result.cost.tokenCost, 160);
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0]?.sourceReference, 'ctx-1');
  });

  it('lets an unsupported citation reach the document for the verifier to reject', async () => {
    const { worker } = modelWorker({
      'sim-primary': {
        kind: 'succeed',
        document: {
          claims: [{
            claimId: 'arch-1',
            statement: 'Unsupported.',
            confidence: 'high',
            evidenceRefs: ['ctx-never-admitted'],
          }],
        },
        inputTokens: 10,
        outputTokens: 5,
      },
    });
    const result = await executeAgenticNode(nodeRequest(), {
      workers: createAgenticWorkerRegistry([worker]),
      recordStore: createInMemoryAgenticNodeRecordStore(),
    });
    // The node succeeds because the node's *own* evidence is admitted; the
    // claim's bogus citation survives for the independent verifier to catch.
    assert.equal(result.status, 'succeeded');
    const claims = (result.structuredOutput as { claims: Array<{ evidenceRefs: string[] }> }).claims;
    assert.deepEqual(claims[0]?.evidenceRefs, ['ctx-never-admitted']);
  });

  it('turns an unknown provider outcome into a reconciliation-required node', async () => {
    const { worker } = modelWorker({ 'sim-primary': { kind: 'timeout' } });
    const result = await executeAgenticNode(nodeRequest(), {
      workers: createAgenticWorkerRegistry([worker]),
      recordStore: createInMemoryAgenticNodeRecordStore(),
    });
    assert.equal(result.status, 'unavailable');
    assert.match(String(result.typedError?.message), /AGENTIC_PROVIDER_TIMEOUT/);
  });

  it('refuses a node whose total token ceiling cannot cover the binding output ceiling', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    const worker = createAgenticModelWorker({
      workerId: 'test.model-worker',
      capabilityId: 'architecture.analyze',
      bindingId: 'sim-primary',
      systemInstruction: 'sys',
      taskStatement: 'task',
      outputSchema: CLAIM_SCHEMA,
      maxTotalTokens: 256,
      maxCostMicros: null,
      admittedContext: () => [{
        contextItemId: 'ctx-1',
        sourceType: 'static_fixture',
        sourceIdentity: 'architecture_contract',
        scope: 'architecture_contract',
        content: 'x',
      }],
      provider: options,
    });
    const result = await executeAgenticNode(nodeRequest(), {
      workers: createAgenticWorkerRegistry([worker]),
      recordStore: createInMemoryAgenticNodeRecordStore(),
    });
    assert.equal(result.status, 'failed');
    assert.match(String(result.typedError?.message), /AGENTIC_PROVIDER_TOKEN_BOUND_INSUFFICIENT/);
    assert.deepEqual(dispatches, []);
  });

  it('refuses a binding the reviewed registry does not carry, before any worker call', async () => {
    const { options, dispatches } = harness({ 'sim-primary': SUCCESS });
    const worker = createAgenticModelWorker({
      workerId: 'test.model-worker',
      capabilityId: 'architecture.analyze',
      bindingId: 'unregistered-binding',
      systemInstruction: 'sys',
      taskStatement: 'task',
      outputSchema: CLAIM_SCHEMA,
      maxTotalTokens: 4_512,
      maxCostMicros: null,
      admittedContext: () => [{
        contextItemId: 'ctx-1',
        sourceType: 'static_fixture',
        sourceIdentity: 'architecture_contract',
        scope: 'architecture_contract',
        content: 'x',
      }],
      provider: options,
    });
    const result = await executeAgenticNode(nodeRequest(), {
      workers: createAgenticWorkerRegistry([worker]),
      recordStore: createInMemoryAgenticNodeRecordStore(),
    });
    assert.equal(result.status, 'denied');
    assert.deepEqual(dispatches, []);
  });

  it('gives the model no tool surface at all', async () => {
    const { worker } = modelWorker({ 'sim-primary': SUCCESS });
    const seen: string[] = [];
    const result = await executeAgenticNode(nodeRequest(), {
      workers: createAgenticWorkerRegistry([worker]),
      recordStore: createInMemoryAgenticNodeRecordStore(),
      tools: { invoke: async (tool) => { seen.push(tool); return null; } },
    });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(seen, [], 'a model worker reaches no tool port');
    assert.equal(result.cost.toolCalls, 0);
  });

  it('keeps the node execution to one worker invocation across replay', async () => {
    const { worker, dispatches } = modelWorker({ 'sim-primary': SUCCESS });
    const recordStore = createInMemoryAgenticNodeRecordStore();
    const workers = createAgenticWorkerRegistry([worker]);
    const first = await executeAgenticNode(nodeRequest(), { workers, recordStore });
    const second = await executeAgenticNode(nodeRequest(), { workers, recordStore });
    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'duplicate');
    assert.equal(second.idempotencyOutcome, 'duplicate');
    assert.equal(dispatches.length, 1, 'a replayed node must not reach the provider again');
  });
});
