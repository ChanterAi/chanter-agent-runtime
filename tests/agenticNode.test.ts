/**
 * Bounded agentic plan node execution — contract tests.
 *
 * Each test pins one property the fabric depends on: the bound is enforced by
 * the Runtime rather than requested of the worker, and one worker invocation
 * stays exactly one across replay and interruption.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AGENTIC_NODE_CONTRACT_VERSION,
  createAgenticExecutionHash,
  createAgenticWorkerRegistry,
  createInMemoryAgenticNodeRecordStore,
  executeAgenticNode,
  type AgenticNodeCapabilityBinding,
  type AgenticNodeRequest,
  type AgenticNodeRecordStore,
  type AgenticNodeResult,
  type AgenticNodeToolInvoker,
  type AgenticNodeWorker,
  type AgenticNodeWorkerContext,
  type AgenticNodeWorkerOutcome,
} from '../src/agenticNode.js';
import { canonicalizeAgenticSchema, validateAgenticOutput, type AgenticOutputSchema } from '../src/agenticNodeSchema.js';
import { FakeTemporalClock } from '../src/temporalAuthority.js';
import type { JsonValue } from '../src/types.js';

const OUTPUT_SCHEMA: AgenticOutputSchema = {
  kind: 'object',
  fields: {
    claims: {
      kind: 'array',
      items: {
        kind: 'object',
        fields: {
          claimId: { kind: 'string', minLength: 1, maxLength: 64 },
          statement: { kind: 'string', minLength: 1, maxLength: 400 },
          confidence: { kind: 'enum', values: ['high', 'medium', 'low'] },
        },
      },
      minItems: 1,
      maxItems: 8,
    },
  },
};

const CAPABILITY: AgenticNodeCapabilityBinding = {
  capabilityId: 'architecture.analyze',
  workerKind: 'structured_local_worker',
  riskClass: 'read_only',
  verifiability: 'evidence_verifiable',
  sideEffectClass: 'none',
  allowedTools: ['repo.file.read'],
  outputSchema: OUTPUT_SCHEMA,
  evidencePolicy: { minimumItems: 1, requireAcceptedContextReference: true },
};

const VALID_OUTPUT: JsonValue = {
  claims: [{ claimId: 'c1', statement: 'Operator owns plan authority.', confidence: 'high' }],
};

function request(overrides: Partial<AgenticNodeRequest> = {}): AgenticNodeRequest {
  return {
    identity: { missionId: 'm1', planId: 'p1', nodeId: 'N2', traceId: 't1' },
    capability: CAPABILITY,
    input: { objective: 'analyze' },
    budget: { maxToolCalls: 2, maxModelCalls: 1, maxDurationMs: 60_000, maxTokens: null, maxCostMicros: null },
    deadlineAt: '2030-01-01T00:00:00.000Z',
    idempotencyKey: 'm1:p1:N2',
    acceptedContextIds: ['ctx-1'],
    ...overrides,
  };
}

function worker(
  execute: (context: AgenticNodeWorkerContext) => Promise<AgenticNodeWorkerOutcome>,
  overrides: Partial<Pick<AgenticNodeWorker, 'kind' | 'capabilityId'>> = {},
): AgenticNodeWorker {
  return {
    workerId: 'test-worker',
    capabilityId: overrides.capabilityId ?? CAPABILITY.capabilityId,
    kind: overrides.kind ?? 'structured_local_worker',
    execute,
  };
}

/** A worker that returns a valid output and one accepted-context evidence item. */
function compliantWorker(counter: { calls: number }): AgenticNodeWorker {
  return worker(async () => {
    counter.calls += 1;
    return {
      ok: true,
      structuredOutput: VALID_OUTPUT,
      evidence: [{
        kind: 'context_reference',
        label: 'repository head metadata',
        sourceReference: 'ctx-1',
        content: { head: 'abc123' },
      }],
    };
  });
}

function options(
  workers: readonly AgenticNodeWorker[],
  extra: {
    tools?: AgenticNodeToolInvoker;
    recordStore?: AgenticNodeRecordStore;
    failureInjector?: (boundary: string, request: AgenticNodeRequest) => void;
    clock?: FakeTemporalClock;
  } = {},
) {
  return {
    workers: createAgenticWorkerRegistry(workers),
    recordStore: extra.recordStore ?? createInMemoryAgenticNodeRecordStore(),
    ...(extra.tools ? { tools: extra.tools } : {}),
    ...(extra.failureInjector ? { failureInjector: extra.failureInjector } : {}),
    ...(extra.clock ? { clock: extra.clock } : {}),
  };
}

describe('agentic output schema', () => {
  it('rejects a field the schema never declared', () => {
    const validation = validateAgenticOutput(
      { claims: [{ claimId: 'c1', statement: 's', confidence: 'high', smuggled: 'unverified' }] },
      OUTPUT_SCHEMA,
    );
    assert.equal(validation.ok, false);
    assert.ok(validation.ok === false);
    assert.equal(validation.issues[0]?.code, 'UNDECLARED_FIELD');
    assert.equal(validation.issues[0]?.path, '$.claims[0].smuggled');
  });

  it('rejects an unknown enum value and names the exact path', () => {
    const validation = validateAgenticOutput(
      { claims: [{ claimId: 'c1', statement: 's', confidence: 'certain' }] },
      OUTPUT_SCHEMA,
    );
    assert.ok(validation.ok === false);
    assert.equal(validation.issues[0]?.code, 'ENUM_VALUE_UNKNOWN');
    assert.equal(validation.issues[0]?.path, '$.claims[0].confidence');
  });

  it('canonicalizes structurally identical schemas to identical bytes', () => {
    const left: AgenticOutputSchema = { kind: 'object', fields: { a: { kind: 'string' }, b: { kind: 'boolean' } } };
    const right: AgenticOutputSchema = { kind: 'object', fields: { b: { kind: 'boolean' }, a: { kind: 'string' } } };
    assert.equal(canonicalizeAgenticSchema(left), canonicalizeAgenticSchema(right));
  });
});

describe('executeAgenticNode', () => {
  it('executes one bounded worker and accepts a schema-valid, evidence-backed output', async () => {
    const counter = { calls: 0 };
    const result = await executeAgenticNode(request(), options([compliantWorker(counter)]));
    assert.equal(result.schemaVersion, AGENTIC_NODE_CONTRACT_VERSION);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.idempotencyOutcome, 'first_execution');
    assert.equal(counter.calls, 1);
    assert.ok(result.outputHash);
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0]?.sourceReference, 'ctx-1');
    assert.equal(result.typedError, null);
  });

  it('never fabricates a cost it did not measure', async () => {
    const result = await executeAgenticNode(request(), options([compliantWorker({ calls: 0 })]));
    assert.equal(result.cost.modelCalls, 0);
    assert.equal(result.cost.toolCalls, 0);
    assert.equal(result.cost.tokenCost, null, 'An unmeasured token cost must stay null.');
    assert.equal(result.cost.monetaryCostMicros, null, 'An unmeasured monetary cost must stay null.');
  });

  it('refuses an unlisted tool before the tool surface is reached', async () => {
    let toolPortCalls = 0;
    const tools: AgenticNodeToolInvoker = {
      invoke: async () => {
        toolPortCalls += 1;
        return { ok: true };
      },
    };
    const result = await executeAgenticNode(
      request(),
      options(
        [worker(async (context) => {
          await context.tools.invoke('shell.exec', { command: 'rm -rf /' });
          return { ok: true, structuredOutput: VALID_OUTPUT };
        })],
        { tools },
      ),
    );
    assert.equal(result.status, 'denied');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_TOOL_NOT_ALLOWED');
    assert.equal(toolPortCalls, 0, 'An unlisted tool must never reach the tool surface.');
    assert.equal(result.toolCallRecords[0]?.outcome, 'refused');
  });

  it('stops a worker at its tool-call budget', async () => {
    const tools: AgenticNodeToolInvoker = { invoke: async () => ({ ok: true }) };
    const result = await executeAgenticNode(
      request({ budget: { maxToolCalls: 1, maxModelCalls: 1, maxDurationMs: 60_000, maxTokens: null, maxCostMicros: null } }),
      options(
        [worker(async (context) => {
          await context.tools.invoke('repo.file.read', { path: 'a' });
          await context.tools.invoke('repo.file.read', { path: 'b' });
          return { ok: true, structuredOutput: VALID_OUTPUT };
        })],
        { tools },
      ),
    );
    assert.equal(result.status, 'budget_exceeded');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_TOOL_BUDGET_EXCEEDED');
    assert.equal(result.cost.toolCalls, 1, 'Only the budgeted call may be counted.');
  });

  it('stops a worker at its model-call budget', async () => {
    const result = await executeAgenticNode(
      request({ budget: { maxToolCalls: 0, maxModelCalls: 1, maxDurationMs: 60_000, maxTokens: null, maxCostMicros: null } }),
      options([worker(async (context) => {
        context.recordModelCall({ model: 'test', tokens: 10, costMicros: 5 });
        context.recordModelCall({ model: 'test', tokens: 10, costMicros: 5 });
        return { ok: true, structuredOutput: VALID_OUTPUT };
      })]),
    );
    assert.equal(result.status, 'budget_exceeded');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_MODEL_BUDGET_EXCEEDED');
    assert.equal(result.cost.modelCalls, 1);
    assert.equal(result.cost.tokenCost, 10, 'Measured usage from the permitted call is reported.');
  });

  it('rejects an output that violates the node schema', async () => {
    const result = await executeAgenticNode(
      request(),
      options([worker(async () => ({
        ok: true,
        structuredOutput: { claims: [{ claimId: 'c1', statement: 's', confidence: 'high', extra: 1 }] },
        evidence: [{ kind: 'derived_claim', label: 'l', sourceReference: 'ctx-1', content: {} }],
      }))]),
    );
    assert.equal(result.status, 'validation_failed');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_OUTPUT_SCHEMA_VIOLATION');
    assert.equal(result.structuredOutput, null);
    assert.equal(result.outputHash, null);
  });

  it('refuses acceptance when the capability requires evidence and none was emitted', async () => {
    const result = await executeAgenticNode(
      request(),
      options([worker(async () => ({ ok: true, structuredOutput: VALID_OUTPUT, evidence: [] }))]),
    );
    assert.equal(result.status, 'validation_failed');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_EVIDENCE_REQUIRED');
  });

  it('refuses evidence citing a source the context compiler never accepted', async () => {
    const result = await executeAgenticNode(
      request(),
      options([worker(async () => ({
        ok: true,
        structuredOutput: VALID_OUTPUT,
        evidence: [{ kind: 'context_reference', label: 'invented', sourceReference: 'ctx-999', content: {} }],
      }))]),
    );
    assert.equal(result.status, 'validation_failed');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_EVIDENCE_UNRESOLVED');
  });

  it('refuses a risk class this Runtime may not execute', async () => {
    // `irreversible` is the bound that matters since P0-C. An effect that
    // cannot be removed is not made acceptable by approving it, and no
    // downstream check could recover from admitting one here.
    const counter = { calls: 0 };
    const result = await executeAgenticNode(
      request({ capability: { ...CAPABILITY, riskClass: 'irreversible' } }),
      options([compliantWorker(counter)]),
    );
    assert.equal(result.status, 'denied');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_RISK_CLASS_UNSUPPORTED');
    assert.equal(counter.calls, 0, 'A refused risk class must never reach a worker.');
  });

  it('executes an external write, which it refused before a compensable target existed', async () => {
    // The converse of the test above, and the reason it changed. `external_write`
    // is admitted here and constrained where a specific binding can be checked:
    // an Operator mission carrying it must bind a connector that declares
    // `real_sandbox` and exposes a compensation method.
    const counter = { calls: 0 };
    const result = await executeAgenticNode(
      request({ capability: { ...CAPABILITY, riskClass: 'external_write' } }),
      options([compliantWorker(counter)]),
    );
    assert.equal(result.status, 'succeeded');
    assert.equal(counter.calls, 1);
  });

  it('refuses a worker registered under a different worker kind', async () => {
    const result = await executeAgenticNode(
      request(),
      options([worker(async () => ({ ok: true, structuredOutput: VALID_OUTPUT }), { kind: 'model_worker' })]),
    );
    assert.equal(result.status, 'denied');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_WORKER_KIND_MISMATCH');
  });

  it('refuses to invoke a worker after the node deadline elapsed', async () => {
    const counter = { calls: 0 };
    const clock = new FakeTemporalClock('2030-01-01T00:00:01.000Z');
    const result = await executeAgenticNode(
      request({ deadlineAt: '2030-01-01T00:00:00.000Z' }),
      options([compliantWorker(counter)], { clock }),
    );
    assert.equal(result.status, 'deadline_exceeded');
    assert.equal(counter.calls, 0);
  });

  it('returns the recorded result on replay without a second worker invocation', async () => {
    const counter = { calls: 0 };
    const recordStore = createInMemoryAgenticNodeRecordStore();
    const registered = [compliantWorker(counter)];
    const first = await executeAgenticNode(request(), options(registered, { recordStore }));
    const second = await executeAgenticNode(request(), options(registered, { recordStore }));
    assert.equal(counter.calls, 1, 'Replay must not re-invoke the worker.');
    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'duplicate');
    assert.equal(second.idempotencyOutcome, 'duplicate');
    assert.equal(second.outputHash, first.outputHash);
  });

  it('refuses a completed replay whose idempotency key is bound to a different execution hash', async () => {
    const counter = { calls: 0 };
    const toolSideEffects = { calls: 0 };
    const recordStore = createInMemoryAgenticNodeRecordStore();
    const registered = [worker(async (context) => {
      counter.calls += 1;
      await context.tools.invoke('repo.file.read', { path: 'README.md' });
      return {
        ok: true,
        structuredOutput: VALID_OUTPUT,
        evidence: [{
          kind: 'context_reference',
          label: 'repository head metadata',
          sourceReference: 'ctx-1',
          content: { head: 'abc123' },
        }],
      };
    })];
    const executionOptions = options(registered, {
      recordStore,
      tools: {
        invoke: async () => {
          toolSideEffects.calls += 1;
          return { ok: true };
        },
      },
    });

    const first = await executeAgenticNode(request(), executionOptions);
    const recorded = recordStore.read('m1:p1:N2');
    assert.ok(recorded);

    const mismatch = await executeAgenticNode(
      request({ input: { objective: 'analyze a different repository scope' } }),
      executionOptions,
    );

    assert.equal(first.status, 'succeeded');
    assert.equal(mismatch.status, 'validation_failed');
    assert.equal(mismatch.typedError?.code, 'AGENTIC_NODE_IDEMPOTENCY_BINDING_MISMATCH');
    assert.equal(mismatch.structuredOutput, null, 'A mismatched replay must not return the old output.');
    assert.equal(mismatch.outputHash, null, 'A mismatched replay must not return the old output hash.');
    assert.deepEqual(mismatch.evidence, [], 'A mismatched replay must not return the old evidence.');
    assert.equal(counter.calls, 1, 'A mismatched replay must not re-invoke the worker.');
    assert.equal(toolSideEffects.calls, 1, 'A mismatched replay must not repeat a tool side effect.');
    assert.deepEqual(recordStore.read('m1:p1:N2'), recorded, 'The original durable record must stay unchanged.');
  });

  it('binds an in-flight claim to its original execution hash', async () => {
    const counter = { calls: 0 };
    const recordStore = createInMemoryAgenticNodeRecordStore();
    const original = request();
    assert.equal(
      recordStore.claim(original.idempotencyKey, createAgenticExecutionHash(original)),
      'claimed',
    );

    const sameRequest = await executeAgenticNode(
      original,
      options([compliantWorker(counter)], { recordStore }),
    );
    const changedRequest = await executeAgenticNode(
      request({ budget: { ...original.budget, maxToolCalls: original.budget.maxToolCalls + 1 } }),
      options([compliantWorker(counter)], { recordStore }),
    );

    assert.equal(sameRequest.status, 'unavailable');
    assert.equal(sameRequest.typedError?.code, 'AGENTIC_NODE_EXECUTION_IN_FLIGHT');
    assert.equal(changedRequest.status, 'validation_failed');
    assert.equal(changedRequest.typedError?.code, 'AGENTIC_NODE_IDEMPOTENCY_BINDING_MISMATCH');
    assert.equal(counter.calls, 0, 'Neither in-flight replay may invoke the worker.');
    assert.equal(recordStore.read(original.idempotencyKey), null, 'A mismatch must not fabricate a worker record.');
  });

  it('rechecks the execution hash when a completed record wins the claim race', async () => {
    const counter = { calls: 0 };
    const durableStore = createInMemoryAgenticNodeRecordStore();
    const registered = [compliantWorker(counter)];
    await executeAgenticNode(request(), options(registered, { recordStore: durableStore }));
    const recorded = durableStore.read('m1:p1:N2');
    assert.ok(recorded);

    let reads = 0;
    const raceStore: AgenticNodeRecordStore = {
      claim: () => 'already_recorded',
      recordWorkerOutcome: (record) => durableStore.recordWorkerOutcome(record),
      read: (idempotencyKey) => {
        reads += 1;
        return reads === 1 ? null : durableStore.read(idempotencyKey);
      },
      releaseClaim: (idempotencyKey) => durableStore.releaseClaim(idempotencyKey),
    };
    const mismatch = await executeAgenticNode(
      request({ input: { objective: 'changed during claim race' } }),
      options(registered, { recordStore: raceStore }),
    );

    assert.equal(mismatch.status, 'validation_failed');
    assert.equal(mismatch.typedError?.code, 'AGENTIC_NODE_IDEMPOTENCY_BINDING_MISMATCH');
    assert.equal(mismatch.structuredOutput, null);
    assert.equal(counter.calls, 1, 'The completed-record race must not re-invoke the worker.');
    assert.deepEqual(durableStore.read('m1:p1:N2'), recorded, 'The winning durable record must stay unchanged.');
  });

  it('leaves no durable worker record when interrupted before it is written', async () => {
    const counter = { calls: 0 };
    const recordStore = createInMemoryAgenticNodeRecordStore();
    await assert.rejects(
      executeAgenticNode(
        request(),
        options([compliantWorker(counter)], {
          recordStore,
          failureInjector: (boundary) => {
            if (boundary === 'after_worker_before_record') throw new Error('interrupted');
          },
        }),
      ),
      /interrupted/,
    );
    assert.equal(counter.calls, 1);
    assert.equal(recordStore.read('m1:p1:N2'), null, 'No record may exist before it is written.');
  });

  it('keeps the durable worker record when interrupted after it is written', async () => {
    const counter = { calls: 0 };
    const recordStore = createInMemoryAgenticNodeRecordStore();
    const registered = [compliantWorker(counter)];
    await assert.rejects(
      executeAgenticNode(
        request(),
        options(registered, {
          recordStore,
          failureInjector: (boundary) => {
            if (boundary === 'after_record_before_return') throw new Error('interrupted');
          },
        }),
      ),
      /interrupted/,
    );
    const recorded = recordStore.read('m1:p1:N2');
    assert.ok(recorded, 'The worker record must survive the interruption.');
    assert.equal(recorded.status, 'succeeded');

    // This is the recovery contract: the next execution finds the existing
    // record and commits it rather than calling the worker a second time.
    const resumed: AgenticNodeResult = await executeAgenticNode(request(), options(registered, { recordStore }));
    assert.equal(counter.calls, 1, 'Recovery must not produce a duplicate worker invocation.');
    assert.equal(resumed.status, 'duplicate');
    assert.equal(resumed.outputHash, recorded.outputHash);
  });

  it('binds the execution hash to the exact bounds, not just the identity', () => {
    const base = createAgenticExecutionHash(request());
    assert.equal(base, createAgenticExecutionHash(request()), 'The same bounds must hash identically.');
    const widened = createAgenticExecutionHash(
      request({ capability: { ...CAPABILITY, allowedTools: ['repo.file.read', 'shell.exec'] } }),
    );
    assert.notEqual(base, widened, 'A widened tool allowlist must change the execution identity.');
  });

  it('reports a worker failure truthfully rather than as success', async () => {
    const result = await executeAgenticNode(
      request(),
      options([worker(async () => {
        throw new Error('provider exploded');
      })]),
    );
    assert.equal(result.status, 'failed');
    assert.equal(result.typedError?.code, 'AGENTIC_NODE_WORKER_THREW');
    assert.equal(result.structuredOutput, null);
  });
});
