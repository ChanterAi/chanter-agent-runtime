/**
 * Child-process worker for the durable Agent Run Ledger tests.
 *
 * Every cross-process assertion in durableMissionRunLedger.test.ts drives real
 * `node` processes through this entry point: two `executeMission` calls inside
 * one process would only re-prove the in-process coalescing, never that run
 * history survives a restart or that two processes cannot both execute.
 *
 * The adapter records each real invocation as its own uniquely named file in
 * `effectsDir`, so counting files counts external side effects exactly, with no
 * append interleaving between concurrent processes.
 *
 * The worker reads the ledger *before* it executes and again afterwards, so the
 * test can assert what a later process actually observes rather than what the
 * parent process happens to still hold in memory.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createDurableIdempotencyStore } from '../../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../../src/durableMissionRunLedger.js';
import type { RuntimeMissionRun } from '../../src/missionRunLedger.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../../src/missions.js';
import type { JsonValue } from '../../src/types.js';

export interface DurableRunLedgerWorkerConfig {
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
  /** Omitted to prove that runtime behavior is unchanged without a ledger. */
  withLedger?: boolean;
  maxEventBytes?: number;
  /** Leaks a secret through the adapter output to prove persistence redaction. */
  leakSecret?: string;
}

/** What one worker process observed, in the order it observed it. */
export interface DurableRunLedgerWorkerReport {
  result: RuntimeMissionResult;
  runsBefore: RuntimeMissionRun[];
  runsAfter: RuntimeMissionRun[];
  readError?: string;
}

const configPath = process.argv[2];
if (!configPath) {
  console.error('durableRunLedgerWorker requires a config file path.');
  process.exit(2);
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as DurableRunLedgerWorkerConfig;

const adapter: RuntimeMissionAdapter = {
  id: 'run-ledger-test-adapter',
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
    const output: JsonValue = config.leakSecret
      ? { apiKey: config.leakSecret, note: `authorization: Bearer ${config.leakSecret}` }
      : { echoed: request.action, executedBy: process.pid };
    return { ok: true, output };
  },
};

async function main(): Promise<void> {
  const store = createDurableIdempotencyStore({ stateDir: config.stateDir });
  const ledger = config.withLedger === false
    ? undefined
    : createDurableMissionRunLedger({
      stateDir: config.stateDir,
      ...(config.maxEventBytes !== undefined ? { maxEventBytes: config.maxEventBytes } : {}),
    });
  const registry = createMissionAdapterRegistry([adapter]);

  // Read first: this is exactly what a later process sees on startup.
  let runsBefore: RuntimeMissionRun[] = [];
  let readError: string | undefined;
  try {
    runsBefore = ledger?.listRunsByMission(config.mission.missionId) ?? [];
  } catch (error) {
    readError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }

  if (config.readyFile) writeFileSync(config.readyFile, 'ready', 'utf8');
  if (config.startFile) {
    while (!existsSync(config.startFile)) await delay(1);
  }

  const result = await executeMission(config.mission, {
    registry,
    idempotencyStore: store,
    ...(ledger ? { runLedger: ledger } : {}),
  });

  let runsAfter: RuntimeMissionRun[] = [];
  try {
    runsAfter = ledger?.listRunsByMission(config.mission.missionId) ?? [];
  } catch (error) {
    readError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }

  const report: DurableRunLedgerWorkerReport = {
    result,
    runsBefore,
    runsAfter,
    ...(readError !== undefined ? { readError } : {}),
  };
  writeFileSync(config.resultFile, JSON.stringify(report), 'utf8');
}

main().catch((error: unknown) => {
  writeFileSync(
    config.resultFile,
    JSON.stringify({ workerError: error instanceof Error ? error.message : String(error) }),
    'utf8'
  );
  process.exit(1);
});
