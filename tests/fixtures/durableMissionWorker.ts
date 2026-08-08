/**
 * Child-process worker for the durable mission claim tests.
 *
 * Every cross-process assertion in durableIdempotencyStore.test.ts drives real
 * `node` processes through this entry point. Two calls inside one process
 * would only re-prove the in-memory store's coalescing, not cross-process
 * exclusion, so the claim path is never exercised in-process there.
 *
 * The adapter records each real invocation as its own uniquely named file in
 * `effectsDir`. Counting files therefore counts external side effects exactly,
 * with no append interleaving between concurrent processes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createDurableIdempotencyStore } from '../../src/durableIdempotencyStore.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
} from '../../src/missions.js';

export interface DurableMissionWorkerConfig {
  stateDir: string;
  effectsDir: string;
  resultFile: string;
  mission: RuntimeMissionRequest;
  /** 'fail' models a downstream refusal that happened before any side effect. */
  adapterMode: 'succeed' | 'fail' | 'throw' | 'hang';
  /** Written once this process is about to call executeMission. */
  readyFile?: string;
  /** Polled until it exists, to line two processes up on the same instant. */
  startFile?: string;
  maxRecordBytes?: number;
}

const configPath = process.argv[2];
if (!configPath) {
  console.error('durableMissionWorker requires a config file path.');
  process.exit(2);
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as DurableMissionWorkerConfig;

const adapter: RuntimeMissionAdapter = {
  id: 'durable-test-adapter',
  product: 'auto_poster',
  version: '1.0.0',
  actions: [
    {
      action: 'test.durable.write',
      description: 'performs exactly one recorded external side effect',
      policyActionType: 'write',
      riskLevel: 'medium',
      executionPolicy: 'local_only',
      requiresIdempotencyKey: true,
    },
    {
      action: 'test.durable.approve',
      description: 'cannot execute without explicit approval',
      policyActionType: 'write',
      riskLevel: 'high',
      executionPolicy: 'requires_approval',
      requiresIdempotencyKey: true,
    },
  ],
  async execute(request) {
    if (config.adapterMode === 'fail') {
      return {
        ok: false,
        status: 'failed',
        errors: [{
          code: 'KNOWN_PRE_SIDE_EFFECT_FAILURE',
          message: 'Downstream refused the request before performing any side effect.',
        }],
      };
    }
    mkdirSync(config.effectsDir, { recursive: true });
    writeFileSync(
      join(config.effectsDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`),
      `${request.missionId}\n`,
      'utf8'
    );
    if (config.adapterMode === 'throw') {
      throw new Error('Adapter lost contact after dispatching an unknown external side effect.');
    }
    if (config.adapterMode === 'hang') {
      // Holds the durable claim open until the parent terminates this process.
      await delay(600_000);
    }
    return { ok: true, output: { echoed: request.action, executedBy: process.pid } };
  },
};

async function main(): Promise<void> {
  const store = createDurableIdempotencyStore({
    stateDir: config.stateDir,
    ...(config.maxRecordBytes !== undefined ? { maxRecordBytes: config.maxRecordBytes } : {}),
  });
  const registry = createMissionAdapterRegistry([adapter]);

  if (config.readyFile) writeFileSync(config.readyFile, 'ready', 'utf8');
  if (config.startFile) {
    while (!existsSync(config.startFile)) await delay(1);
  }

  const result = await executeMission(config.mission, { registry, idempotencyStore: store });
  writeFileSync(config.resultFile, JSON.stringify(result), 'utf8');
}

main().catch((error: unknown) => {
  writeFileSync(
    config.resultFile,
    JSON.stringify({ workerError: error instanceof Error ? error.message : String(error) }),
    'utf8'
  );
  process.exit(1);
});
