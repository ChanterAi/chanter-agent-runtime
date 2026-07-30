/**
 * Child-process worker for the unknown-outcome reconciliation tests.
 *
 * Every claim about cross-process reconciliation safety is proven with real
 * `node` processes: concurrent reconcilers, a reconciler racing a live owner,
 * and a reconciler killed at a controlled crash boundary. None of that can be
 * simulated inside one process without re-proving something weaker.
 *
 * The adapter records each real invocation as its own uniquely named file in
 * `effectsDir`, so counting files counts external side effects exactly.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createDurableIdempotencyStore } from '../../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../../src/durableMissionRunLedger.js';
import {
  createDurableMissionReconciler,
  type RuntimeReconciliationBoundary,
} from '../../src/durableMissionReconciliation.js';
import type {
  RuntimeReconciliationCandidate,
  RuntimeReconciliationDecision,
  RuntimeReconciliationOutcome,
} from '../../src/missionReconciliation.js';
import type { RuntimeMissionRun } from '../../src/missionRunLedger.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../../src/missions.js';
import type { JsonValue } from '../../src/types.js';

export interface ReconciliationWorkerConfig {
  stateDir: string;
  effectsDir: string;
  resultFile: string;
  mode: 'execute' | 'reconcile' | 'inspect';
  /** `execute` mode. */
  mission?: RuntimeMissionRequest;
  /** `throw_before` throws without ever writing a side-effect marker. */
  adapterMode?: 'succeed' | 'fail' | 'throw' | 'throw_before' | 'hang';
  /** `reconcile` mode: everything but the observation token, which is read live. */
  decision?: Omit<RuntimeReconciliationDecision, 'observationToken'> & { observationToken?: string };
  /** When true, the worker reads the current candidate token instead of using a supplied one. */
  useCandidateToken?: boolean;
  /** Hard-kills this process at the named reconciliation boundary. */
  crashAt?: RuntimeReconciliationBoundary;
  /** Written once this process is about to act. */
  readyFile?: string;
  /** Polled until it exists, to line two processes up on the same instant. */
  startFile?: string;
}

export interface ReconciliationWorkerReport {
  candidatesBefore: RuntimeReconciliationCandidate[];
  candidatesAfter: RuntimeReconciliationCandidate[];
  runsAfter: RuntimeMissionRun[];
  missionResult?: RuntimeMissionResult;
  outcome?: RuntimeReconciliationOutcome;
  error?: string;
}

const configPath = process.argv[2];
if (!configPath) {
  console.error('reconciliationWorker requires a config file path.');
  process.exit(2);
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as ReconciliationWorkerConfig;

const adapter: RuntimeMissionAdapter = {
  id: 'reconciliation-test-adapter',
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
    if (config.adapterMode === 'throw_before') {
      // The claim becomes unresolved with provably no side effect, which is the
      // only state a `confirm_not_executed` decision can honestly describe.
      throw new Error('Adapter lost contact before dispatching anything downstream.');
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
      await delay(600_000);
    }
    const output: JsonValue = { echoed: request.action, executedBy: process.pid };
    return { ok: true, output };
  },
};

function openState() {
  const store = createDurableIdempotencyStore({ stateDir: config.stateDir });
  const ledger = createDurableMissionRunLedger({ stateDir: config.stateDir });
  const reconciler = createDurableMissionReconciler({
    stateDir: config.stateDir,
    store,
    ledger,
    ...(config.crashAt
      ? {
        failureInjector: (boundary: RuntimeReconciliationBoundary) => {
          // A hard kill, not a throw: `finally` blocks must not run, or the
          // crash boundary would clean up after itself and prove nothing.
          if (boundary === config.crashAt) process.kill(process.pid, 'SIGKILL');
        },
      }
      : {}),
  });
  return { store, ledger, reconciler };
}

async function main(): Promise<void> {
  const { store, ledger, reconciler } = openState();
  const report: ReconciliationWorkerReport = {
    candidatesBefore: [],
    candidatesAfter: [],
    runsAfter: [],
  };

  try {
    report.candidatesBefore = reconciler.listCandidates();
  } catch (error) {
    report.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }

  if (config.readyFile) writeFileSync(config.readyFile, 'ready', 'utf8');
  if (config.startFile) {
    while (!existsSync(config.startFile)) await delay(1);
  }

  if (config.mode === 'execute') {
    const registry = createMissionAdapterRegistry([adapter]);
    report.missionResult = await executeMission(config.mission!, {
      registry,
      idempotencyStore: store,
      runLedger: ledger,
    });
  } else if (config.mode === 'reconcile') {
    const supplied = config.decision!;
    const observationToken = config.useCandidateToken
      ? reconciler.inspectMission(supplied.missionId)?.observationToken ?? 'no-candidate'
      : supplied.observationToken ?? 'no-token';
    report.outcome = reconciler.resolve({ ...supplied, observationToken } as RuntimeReconciliationDecision);
  }

  try {
    report.candidatesAfter = reconciler.listCandidates();
    if (config.mission) report.runsAfter = ledger.listRunsByMission(config.mission.missionId);
    else if (config.decision) report.runsAfter = ledger.listRunsByMission(config.decision.missionId);
  } catch (error) {
    report.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }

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
