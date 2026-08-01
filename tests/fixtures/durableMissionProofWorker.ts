/**
 * Child-process worker for the durable end-to-end mission proof.
 *
 * Every process boundary in that proof is a real `node` process over one shared
 * durable state directory: the process that executes, the process that observes
 * the ambiguity afterwards, the process that decides, and the process that
 * replays. Nothing about restart survival can be proven by re-entering the same
 * process, so nothing here is simulated.
 *
 * Two things distinguish this worker from `reconciliationWorker`, which proves
 * the reconciliation primitive itself:
 *
 *  1. its action is approval-gated (`high` risk, `publish_guarded`), so the
 *     validation -> approval -> policy chain in front of execution authority is
 *     genuinely exercised rather than bypassed by a low-risk action spec;
 *  2. every run reports the durable truth it can *read back from disk* —
 *     claim, result, runs, resolutions — so each assertion is made against
 *     state reconstructed by a fresh process with no in-memory carry-over.
 *
 * The adapter records each real invocation as its own uniquely named file in
 * `effectsDir`, so counting files counts external side effects exactly, across
 * every process that ever ran.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createDurableIdempotencyStore } from '../../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../../src/durableMissionRunLedger.js';
import { createDurableMissionReconciler } from '../../src/durableMissionReconciliation.js';
import type {
  RuntimeReconciliationCandidate,
  RuntimeReconciliationDecision,
  RuntimeReconciliationOutcome,
  RuntimeReconciliationRecord,
} from '../../src/missionReconciliation.js';
import type { RuntimeMissionRun } from '../../src/missionRunLedger.js';
import {
  createRuntimeApprovalTrustStore,
  type RuntimeApprovalTrustedIssuer,
} from '../../src/approvalIssuerAuthenticity.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionApprovalAuthorityInput,
  type RuntimeMissionDurableStateView,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../../src/missions.js';
import type { JsonValue } from '../../src/types.js';

/**
 * The one action the proof drives. Approval-gated on purpose. The test restates
 * this literal rather than importing it: this module is a program, so importing
 * its body would start a worker with no config.
 */
const PROOF_ACTION = 'proof.durable.publish';

export type DurableMissionProofAdapterMode =
  /** One recorded side effect, then a truthful success. */
  | 'succeed'
  /** One recorded side effect, then loss of contact: the outcome is unknown. */
  | 'ambiguous'
  /** Loss of contact with provably no side effect. */
  | 'fail_before_dispatch'
  /** One recorded side effect, then block inside the adapter until killed. */
  | 'block';

export interface DurableMissionProofWorkerConfig {
  stateDir: string;
  effectsDir: string;
  resultFile: string;
  mode: 'execute' | 'reconcile' | 'inspect';
  /** `execute` mode. */
  mission?: RuntimeMissionRequest;
  adapterMode?: DurableMissionProofAdapterMode;
  /** Exact persisted checkpoint/observation authority for approval-gated execution. */
  approvalAuthority?: RuntimeMissionApprovalAuthorityInput;
  /** Public trusted-issuer material; the signing key never crosses this boundary. */
  trustedIssuers?: readonly RuntimeApprovalTrustedIssuer[];
  /** `reconcile` mode: everything but the observation token, which may be read live. */
  decision?: Omit<RuntimeReconciliationDecision, 'observationToken'> & { observationToken?: string };
  /** When true, the worker reads the current candidate token instead of the supplied one. */
  useCandidateToken?: boolean;
  /** Mission whose durable truth is read back and reported. Defaults to the acted-on mission. */
  inspectMissionId?: string;
  /** Written once this process is about to act. */
  readyFile?: string;
  /** Polled until it exists, to line two processes up on the same instant. */
  startFile?: string;
}

/** Durable truth as reconstructed by this process, after it acted. */
export interface DurableMissionProofReport {
  pid: number;
  missionResult?: RuntimeMissionResult;
  outcome?: RuntimeReconciliationOutcome;
  candidateBefore: RuntimeReconciliationCandidate | null;
  candidateAfter: RuntimeReconciliationCandidate | null;
  durableState: RuntimeMissionDurableStateView | null;
  runs: RuntimeMissionRun[];
  resolutions: RuntimeReconciliationRecord[];
  error?: string;
}

const configPath = process.argv[2];
if (!configPath) {
  console.error('durableMissionProofWorker requires a config file path.');
  process.exit(2);
}

const config = JSON.parse(readFileSync(configPath, 'utf8')) as DurableMissionProofWorkerConfig;

function recordSideEffect(missionId: string): void {
  mkdirSync(config.effectsDir, { recursive: true });
  writeFileSync(
    join(config.effectsDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`),
    `${missionId}\n`,
    'utf8'
  );
}

const adapter: RuntimeMissionAdapter = {
  id: 'durable-proof-adapter',
  product: 'auto_poster',
  version: '1.0.0',
  actions: [
    {
      action: PROOF_ACTION,
      description: 'performs exactly one recorded external side effect',
      policyActionType: 'write',
      // `high` forces the approval gate through the real transition table, so an
      // unapproved mission provably never reaches durable execution authority.
      riskLevel: 'high',
      executionPolicy: 'publish_guarded',
      requiresIdempotencyKey: true,
    },
  ],
  async execute(request) {
    if (config.adapterMode === 'fail_before_dispatch') {
      // The claim becomes unresolved with provably no side effect, which is the
      // only state a `confirm_not_executed` decision can honestly describe.
      throw new Error('Adapter lost contact before dispatching anything downstream.');
    }
    recordSideEffect(request.missionId);
    if (config.adapterMode === 'ambiguous') {
      throw new Error('Adapter lost contact after dispatching an unknown external side effect.');
    }
    if (config.adapterMode === 'block') {
      // Held open so the parent can observe a genuinely active claim owned by a
      // live process. Only a kill ends it.
      await delay(600_000);
    }
    const output: JsonValue = { published: true, executedBy: process.pid, action: request.action };
    return { ok: true, output };
  },
};

function openRuntime() {
  const store = createDurableIdempotencyStore({ stateDir: config.stateDir });
  const ledger = createDurableMissionRunLedger({ stateDir: config.stateDir });
  const reconciler = createDurableMissionReconciler({ stateDir: config.stateDir, store, ledger });
  return { store, ledger, reconciler };
}

async function main(): Promise<void> {
  const { store, ledger, reconciler } = openRuntime();
  const missionId = config.inspectMissionId
    ?? config.mission?.missionId
    ?? config.decision?.missionId
    ?? '';
  const report: DurableMissionProofReport = {
    pid: process.pid,
    candidateBefore: null,
    candidateAfter: null,
    durableState: null,
    runs: [],
    resolutions: [],
  };

  try {
    report.candidateBefore = missionId ? reconciler.inspectMission(missionId) ?? null : null;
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
      approvalAuthority: config.approvalAuthority,
      ...(config.trustedIssuers
        ? { approvalTrustStore: createRuntimeApprovalTrustStore(config.trustedIssuers) }
        : {}),
    });
  } else if (config.mode === 'reconcile') {
    const supplied = config.decision!;
    const observationToken = config.useCandidateToken
      ? reconciler.inspectMission(supplied.missionId)?.observationToken ?? 'no-candidate'
      : supplied.observationToken ?? 'no-token';
    report.outcome = reconciler.resolve({ ...supplied, observationToken } as RuntimeReconciliationDecision);
  }

  // Everything below is read back from disk by this process. It is the proof
  // that mission truth needs no process-local memory to reconstruct.
  try {
    if (missionId) {
      report.candidateAfter = reconciler.inspectMission(missionId) ?? null;
      report.durableState = store.inspectDurableState!(missionId);
      report.runs = ledger.listRunsByMission(missionId);
      report.resolutions = reconciler.listResolutionsByMission(missionId);
    }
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
