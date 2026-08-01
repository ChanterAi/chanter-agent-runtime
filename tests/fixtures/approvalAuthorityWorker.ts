/**
 * Real child-process worker for persisted approval authority proofs.
 *
 * The durable idempotency store and run ledger intentionally share one state
 * directory, while every adapter invocation creates one exclusive effect file.
 * A parent test can therefore prove restart/concurrency/crash behavior from
 * durable production state rather than process-local counters.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { RuntimeApprovalObservation } from '../../src/approvalCheckpointAuthority.js';
import {
  createRuntimeApprovalTrustStore,
  type RuntimeApprovalTrustedIssuer,
} from '../../src/approvalIssuerAuthenticity.js';
import { createDurableIdempotencyStore } from '../../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../../src/durableMissionRunLedger.js';
import type { RuntimeMissionRun } from '../../src/missionRunLedger.js';
import { FakeTemporalClock } from '../../src/temporalAuthority.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type ExecuteMissionOptions,
  type RuntimeMissionAdapter,
  type RuntimeMissionApprovalAuthorityInput,
  type RuntimeMissionDurableStateView,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../../src/missions.js';

export type ApprovalAuthorityWorkerFailureBoundary =
  | 'after_approval_checkpoint_persistence'
  | 'after_approval_observation_persistence'
  | 'after_claim_acquisition_before_approval_guard'
  | 'after_approval_guard_refusal_evidence_before_claim_release';

export interface ApprovalAuthorityWorkerConfig {
  stateDir: string;
  /** Must exactly match approvalAuthority.repositoryRoot. */
  repositoryRoot: string;
  request: RuntimeMissionRequest;
  approvalAuthority: RuntimeMissionApprovalAuthorityInput;
  /** Published immutably before executeMission when supplied. */
  approvalObservation?: RuntimeApprovalObservation;
  resultFile: string;
  effectDir: string;
  adapterMode: 'succeed' | 'hang';
  /** Written immediately before this worker waits or calls executeMission. */
  readyFile?: string;
  /** When present, executeMission does not begin until this path exists. */
  startFile?: string;
  /** Simulates abrupt process loss at an existing production failure boundary. */
  failureBoundary?: ApprovalAuthorityWorkerFailureBoundary;
  /**
   * Canonical UTC instant this worker evaluates approval expiry at. Supplying it
   * makes cross-process expiry proofs deterministic instead of wall-clock bound.
   */
  evaluationInstant?: string;
  /**
   * Trusted issuers this worker verifies against. Only public key material
   * crosses the process boundary; the parent keeps the signing key.
   */
  trustedIssuers: readonly RuntimeApprovalTrustedIssuer[];
}

interface ApprovalAuthorityWorkerSnapshot {
  readonly durableState: RuntimeMissionDurableStateView | null;
  readonly runs: RuntimeMissionRun[];
  readonly snapshotError?: string;
}

export interface ApprovalAuthorityWorkerResultReport extends ApprovalAuthorityWorkerSnapshot {
  readonly kind: 'result';
  readonly result: RuntimeMissionResult;
}

export interface ApprovalAuthorityWorkerCrashMarker extends ApprovalAuthorityWorkerSnapshot {
  readonly kind: 'crash_marker';
  readonly boundary: ApprovalAuthorityWorkerFailureBoundary;
  readonly missionId: string;
}

export interface ApprovalAuthorityWorkerErrorReport {
  readonly kind: 'worker_error';
  readonly errorName: string;
  readonly message: string;
}

const configPath = process.argv[2];
if (!configPath) {
  console.error('approvalAuthorityWorker requires a config file path.');
  process.exit(2);
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as ApprovalAuthorityWorkerConfig;

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value), { encoding: 'utf8', flag: 'w' });
}

function writeGate(filePath: string, value: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, value, { encoding: 'utf8', flag: 'w' });
}

async function main(): Promise<void> {
  if (config.repositoryRoot !== config.approvalAuthority.repositoryRoot) {
    throw new Error('Worker repositoryRoot must exactly match approvalAuthority.repositoryRoot.');
  }
  if (config.request.action.length === 0) {
    throw new Error('Worker request.action must be nonblank.');
  }

  const store = createDurableIdempotencyStore({
    stateDir: config.stateDir,
    ownerId: 'approval-authority-worker',
  });
  const runLedger = createDurableMissionRunLedger({
    stateDir: config.stateDir,
    ownerId: 'approval-authority-worker',
  });

  const snapshot = (): ApprovalAuthorityWorkerSnapshot => {
    let durableState: RuntimeMissionDurableStateView | null = null;
    let runs: RuntimeMissionRun[] = [];
    const errors: string[] = [];
    try {
      durableState = store.inspectDurableState?.(config.request.missionId) ?? null;
    } catch (error) {
      errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
    try {
      runs = runLedger.listRunsByMission(config.request.missionId);
    } catch (error) {
      errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
    return {
      durableState,
      runs,
      ...(errors.length > 0 ? { snapshotError: errors.join('; ') } : {}),
    };
  };

  const crashAt = (boundary: ApprovalAuthorityWorkerFailureBoundary): never => {
    const marker: ApprovalAuthorityWorkerCrashMarker = {
      kind: 'crash_marker',
      boundary,
      missionId: config.request.missionId,
      ...snapshot(),
    };
    writeJson(config.resultFile, marker);
    // Abrupt exit deliberately bypasses normal result and claim cleanup paths.
    process.exit(86);
  };

  const adapter: RuntimeMissionAdapter = {
    id: 'approval-authority-worker-adapter',
    product: config.request.product,
    version: '1.0.0',
    actions: [{
      action: config.request.action,
      description: 'Performs one approval-bound cross-process test effect.',
      policyActionType: 'write',
      riskLevel: 'high',
      executionPolicy: 'requires_approval',
      requiresIdempotencyKey: true,
      downstreamOperationType: 'approval-test:write',
    }],
    async execute(request) {
      mkdirSync(config.effectDir, { recursive: true });
      writeFileSync(
        join(config.effectDir, `${process.pid}-${randomUUID()}.effect`),
        `${request.missionId}\n`,
        { encoding: 'utf8', flag: 'wx' },
      );
      if (config.adapterMode === 'hang') {
        // The parent terminates this worker after observing its effect file.
        await delay(600_000);
      }
      return {
        ok: true,
        output: {
          executed: true,
          action: request.action,
        },
      };
    },
  };

  if (config.readyFile !== undefined) writeGate(config.readyFile, 'ready');
  if (config.startFile !== undefined) {
    while (!existsSync(config.startFile)) await delay(1);
  }

  if (config.approvalObservation !== undefined) {
    const publication = store.persistApprovalObservation(config.approvalObservation);
    if (publication.status === 'conflict') {
      throw new Error('Supplied approval observation conflicts with immutable durable state.');
    }
    if (config.failureBoundary === 'after_approval_observation_persistence') {
      crashAt('after_approval_observation_persistence');
    }
  } else if (config.failureBoundary === 'after_approval_observation_persistence') {
    throw new Error('after_approval_observation_persistence requires approvalObservation.');
  }

  const failureInjector: NonNullable<ExecuteMissionOptions['failureInjector']> = (boundary) => {
    if (boundary !== config.failureBoundary) return;
    crashAt(boundary);
  };

  const result = await executeMission(config.request, {
    registry: createMissionAdapterRegistry([adapter]),
    idempotencyStore: store,
    runLedger,
    approvalAuthority: config.approvalAuthority,
    approvalTrustStore: createRuntimeApprovalTrustStore(config.trustedIssuers),
    ...(config.evaluationInstant === undefined
      ? {}
      : { clock: new FakeTemporalClock(config.evaluationInstant) }),
    ...(config.failureBoundary !== undefined ? { failureInjector } : {}),
  });
  const report: ApprovalAuthorityWorkerResultReport = {
    kind: 'result',
    result,
    ...snapshot(),
  };
  writeJson(config.resultFile, report);
}

main().catch((error: unknown) => {
  const report: ApprovalAuthorityWorkerErrorReport = {
    kind: 'worker_error',
    errorName: error instanceof Error ? error.name : 'UnknownError',
    message: error instanceof Error ? error.message : String(error),
  };
  writeJson(config.resultFile, report);
  process.exit(1);
});
