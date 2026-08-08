import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  APPROVAL_CLEAN_STATE_POLICY,
  attachRuntimeApprovalAuthenticity,
  createRuntimeApprovalObservation,
  inspectRuntimeApprovalRepository,
  type RuntimeApprovalEvidenceReference,
} from '../../src/approvalCheckpointAuthority.js';
import type { RuntimeApprovalTrustStore } from '../../src/approvalIssuerAuthenticity.js';
import {
  createTestApprovalIssuer,
  createTestTrustStoreForAnyPolicy,
  type TestApprovalIssuer,
} from './approvalIssuerFixture.js';
import { createDurableIdempotencyStore } from '../../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../../src/durableMissionRunLedger.js';
import {
  executeMission,
  type ExecuteMissionOptions,
  type RuntimeMissionAdapterRegistry,
  type RuntimeMissionApprovalAuthorityInput,
  type RuntimeMissionRequest,
  type RuntimeMissionResult,
} from '../../src/missions.js';
import type { TemporalClock } from '../../src/temporalAuthority.js';

/** Fixed observation instant so every expiry proof is deterministic. */
export const HARNESS_OBSERVED_AT = '2026-08-01T00:00:00.000Z';

export interface ApprovalAuthorityHarnessOptions {
  /** Injected into every executeMission call this harness makes. */
  clock?: TemporalClock;
  /** Overrides the disposable issuer, so unknown-issuer proofs can sign for real. */
  issuer?: TestApprovalIssuer;
  /** Overrides the trust store, so unknown-issuer/key proofs can withhold trust. */
  trustStore?: RuntimeApprovalTrustStore;
  /** Bounds the approval the harness publishes; absent means unbounded. */
  approvalExpiresAt?: string;
  /** Extra options merged into the guarded resume call. */
  executeOverrides?: Partial<ExecuteMissionOptions>;
}

export interface ApprovalAuthorityHarness {
  repositoryRoot: string;
  stateDir: string;
  issuer: TestApprovalIssuer;
  trustStore: RuntimeApprovalTrustStore;
  store: ReturnType<typeof createDurableIdempotencyStore>;
  runLedger: ReturnType<typeof createDurableMissionRunLedger>;
  authorityFor(
    request: RuntimeMissionRequest,
    operationId: string,
    overrides?: Partial<RuntimeMissionApprovalAuthorityInput>
  ): RuntimeMissionApprovalAuthorityInput;
  approve(
    request: RuntimeMissionRequest,
    registry: RuntimeMissionAdapterRegistry,
    operationId: string,
    overrides?: Partial<RuntimeMissionApprovalAuthorityInput>
  ): Promise<RuntimeMissionApprovalAuthorityInput>;
  executeApproved(
    request: RuntimeMissionRequest,
    registry: RuntimeMissionAdapterRegistry,
    operationId: string,
    overrides?: Partial<RuntimeMissionApprovalAuthorityInput>
  ): Promise<RuntimeMissionResult>;
}

function git(repositoryRoot: string, args: readonly string[]): string {
  const outcome = spawnSync('git', ['-C', repositoryRoot, ...args], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  if (outcome.status !== 0 || outcome.error) {
    throw new Error(`Git fixture command failed: git ${args.join(' ')}`);
  }
  return outcome.stdout.trim();
}

export function initializeApprovalTestRepository(repositoryRoot: string): void {
  mkdirSync(repositoryRoot, { recursive: true });
  git(repositoryRoot, ['init', '--quiet']);
  git(repositoryRoot, ['config', 'user.name', 'CHANTER Runtime Tests']);
  git(repositoryRoot, ['config', 'user.email', 'runtime-tests@invalid.local']);
  writeFileSync(join(repositoryRoot, 'authority.txt'), 'approval authority fixture\n', 'utf8');
  git(repositoryRoot, ['add', '--', 'authority.txt']);
  git(repositoryRoot, ['commit', '--quiet', '-m', 'approval authority fixture']);
}

const TEST_EVIDENCE: readonly RuntimeApprovalEvidenceReference[] = Object.freeze([{
  evidenceId: 'handoff-evidence-v1',
  kind: 'artifact',
  sha256: 'a'.repeat(64),
}]);

export function createApprovalAuthorityHarness(
  root: string,
  harnessOptions: ApprovalAuthorityHarnessOptions = {}
): ApprovalAuthorityHarness {
  const repositoryRoot = join(root, 'repository');
  const stateDir = join(root, 'state');
  initializeApprovalTestRepository(repositoryRoot);
  const store = createDurableIdempotencyStore({ stateDir, ownerId: 'approval-test-owner' });
  const runLedger = createDurableMissionRunLedger({ stateDir, ownerId: 'approval-test-owner' });
  const issuer = harnessOptions.issuer ?? createTestApprovalIssuer();
  // Fixtures authorize every policy id this harness mints, so scope proofs stay
  // explicit rather than accidental.
  const trustStore = harnessOptions.trustStore ?? createTestTrustStoreForAnyPolicy([issuer]);

  const authorityFor = (
    request: RuntimeMissionRequest,
    operationId: string,
    overrides: Partial<RuntimeMissionApprovalAuthorityInput> = {}
  ): RuntimeMissionApprovalAuthorityInput => {
    const inspection = inspectRuntimeApprovalRepository(repositoryRoot);
    return {
      operationId,
      stepId: `step:${request.action}`,
      checkpointId: `checkpoint:${request.missionId}`,
      approvalRequestId: `approval:${request.missionId}`,
      approvalPolicyId: `policy:${request.action}:v1`,
      repositoryId: inspection.repositoryId,
      repositoryRoot: inspection.repositoryRoot,
      expectedHead: inspection.head,
      cleanStatePolicy: APPROVAL_CLEAN_STATE_POLICY,
      evidenceReferences: TEST_EVIDENCE,
      ...overrides,
    };
  };

  const approve = async (
    request: RuntimeMissionRequest,
    registry: RuntimeMissionAdapterRegistry,
    operationId: string,
    overrides: Partial<RuntimeMissionApprovalAuthorityInput> = {}
  ): Promise<RuntimeMissionApprovalAuthorityInput> => {
    const existingManifest = store.getApprovalCheckpointManifest(request.missionId);
    let authority = authorityFor(request, operationId, overrides);
    if (!existingManifest) {
      const pending = await executeMission(request, {
        registry,
        idempotencyStore: store,
        runLedger,
        approvalAuthority: authority,
        approvalTrustStore: trustStore,
        ...(harnessOptions.clock ? { clock: harnessOptions.clock } : {}),
      });
      if (pending.status !== 'approval_required') {
        throw new Error(`Expected approval_required while creating checkpoint, received ${pending.status}.`);
      }
    }
    const manifest = store.getApprovalCheckpointManifest(request.missionId);
    if (!manifest) throw new Error('Approval checkpoint was not persisted.');
    let observation = store.getApprovalObservation(request.missionId);
    if (!observation) {
      observation = createRuntimeApprovalObservation({
        approvalRequestId: manifest.approvalRequestId,
        checkpointId: manifest.checkpointId,
        missionId: manifest.missionId,
        operationId: manifest.operationId,
        action: manifest.action,
        stepId: manifest.stepId,
        repositoryId: manifest.repositoryId,
        expectedHead: manifest.expectedHead,
        approvalPolicyId: manifest.approvalPolicyId,
        status: 'approved',
        approverId: 'founder',
        note: 'Approved by production-backed test harness.',
        evidenceReferences: TEST_EVIDENCE,
        checkpointManifestHash: manifest.manifestHash,
        observedAt: HARNESS_OBSERVED_AT,
        ...(harnessOptions.approvalExpiresAt === undefined
          ? {}
          : { approvalExpiresAt: harnessOptions.approvalExpiresAt }),
      });
      // Signed exactly the way Operator signs: over the finished
      // `observationHash`, which transitively binds every semantic field.
      observation = attachRuntimeApprovalAuthenticity(
        observation,
        issuer.authenticityFor(observation.observationHash),
      );
      const published = store.persistApprovalObservation(observation);
      if (published.status === 'conflict') throw new Error('Approval observation publication conflicted.');
      observation = published.value;
    }
    authority = {
      ...authority,
      manifestHash: manifest.manifestHash,
      observationHash: observation.observationHash,
    };
    return authority;
  };

  const executeApproved = async (
    request: RuntimeMissionRequest,
    registry: RuntimeMissionAdapterRegistry,
    operationId: string,
    overrides: Partial<RuntimeMissionApprovalAuthorityInput> = {}
  ): Promise<RuntimeMissionResult> => {
    const authority = await approve(request, registry, operationId, overrides);
    const options: ExecuteMissionOptions = {
      registry,
      idempotencyStore: store,
      runLedger,
      approvalAuthority: authority,
      approvalTrustStore: trustStore,
      ...(harnessOptions.clock ? { clock: harnessOptions.clock } : {}),
      ...harnessOptions.executeOverrides,
    };
    return executeMission(request, options);
  };

  return { repositoryRoot, stateDir, issuer, trustStore, store, runLedger, authorityFor, approve, executeApproved };
}
