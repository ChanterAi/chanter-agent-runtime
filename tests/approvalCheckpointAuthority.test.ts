import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  createApprovalAuthorityBindingHash,
  createRuntimeApprovalAuthorityEvidence,
  createRuntimeApprovalCheckpointManifest,
  createRuntimeApprovalObservation,
  decodeRuntimeApprovalCheckpointManifest,
  decodeRuntimeApprovalObservation,
  inspectRuntimeApprovalRepository,
  isRuntimeApprovalObservationExpired,
} from '../src/approvalCheckpointAuthority.js';
import {
  createTemporalPolicyBindingHash,
  evaluateTemporalEligibilityV1,
  FakeTemporalClock,
  TEMPORAL_AUTHORITY_FIXTURES_V1,
  TEMPORAL_AUTHORITY_SCHEMA_VERSION,
} from '../src/temporalAuthority.js';
import { createDurableIdempotencyStore } from '../src/durableIdempotencyStore.js';
import { createDurableMissionRunLedger } from '../src/durableMissionRunLedger.js';
import { classifyReconciliationCandidate } from '../src/missionReconciliation.js';
import {
  createMissionAdapterRegistry,
  createInMemoryIdempotencyStore,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
} from '../src/missions.js';
import {
  createApprovalAuthorityHarness,
  HARNESS_OBSERVED_AT,
} from './fixtures/approvalAuthorityHarness.js';
import type {
  ApprovalAuthorityWorkerConfig,
  ApprovalAuthorityWorkerResultReport,
} from './fixtures/approvalAuthorityWorker.js';
import {
  createTestApprovalIssuer,
  signTestObservation,
  testTrustedIssuerConfig,
} from './fixtures/approvalIssuerFixture.js';
import type { RuntimeApprovalTrustedIssuer } from '../src/approvalIssuerAuthenticity.js';

const testRoot = mkdtempSync(join(tmpdir(), 'chanter-approval-authority-'));
let caseCounter = 0;
const workerPath = fileURLToPath(new URL('./fixtures/approvalAuthorityWorker.js', import.meta.url));

after(() => rmSync(testRoot, { recursive: true, force: true }));

function nextCase(): string {
  return join(testRoot, `case-${++caseCounter}`);
}

function missionStateFile(stateDir: string, suffix: string): string {
  const missionsDir = join(stateDir, 'missions');
  const matches = readdirSync(missionsDir).filter((name) => name.endsWith(suffix));
  assert.equal(matches.length, 1, `expected exactly one ${suffix} mission record`);
  return join(missionsDir, matches[0]!);
}

function git(repositoryRoot: string, args: readonly string[]): string {
  const outcome = spawnSync('git', ['-C', repositoryRoot, ...args], {
    encoding: 'utf8', shell: false, windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  assert.equal(outcome.status, 0, outcome.stderr || `git ${args.join(' ')} failed`);
  return outcome.stdout.trim();
}

/**
 * Inspects a checkout in a child process whose temporary root is private to one
 * assertion. The inspector pins `tmpdir()` at module bootstrap, so a fresh child
 * pins exactly this directory. Sampling the real shared temp root instead would
 * race every other test file that inspects a repository concurrently.
 */
function inspectWithPrivateTemporaryRoot(
  repositoryRoot: string,
  temporaryRoot: string
): { status: number | null; stdout: string } {
  const moduleUrl = new URL('../src/approvalCheckpointAuthority.js', import.meta.url).href;
  const source = [
    `const module = await import(${JSON.stringify(moduleUrl)});`,
    'try {',
    '  module.inspectRuntimeApprovalRepository(process.argv[1]);',
    "  process.stdout.write('clean');",
    '} catch (error) {',
    "  process.stdout.write('threw:' + (error instanceof Error ? error.message : String(error)));",
    '}',
  ].join('\n');
  const outcome = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', source, repositoryRoot],
    {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: { ...process.env, TEMP: temporaryRoot, TMP: temporaryRoot, TMPDIR: temporaryRoot },
    },
  );
  assert.equal(outcome.error, undefined, 'isolated inspector child failed to start');
  return { status: outcome.status, stdout: outcome.stdout };
}

/**
 * Content fingerprint of one checkout, including `.git`. Directory entries are
 * listed too, so an added empty directory is a difference rather than a silent
 * no-op. Only content is hashed: an mtime-only touch is not a mutation.
 */
function fingerprintTree(root: string): string {
  const entries: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
      (left, right) => left.name.localeCompare(right.name),
    )) {
      const absolute = join(directory, entry.name);
      const key = relative(root, absolute).replaceAll('\\', '/');
      const stats = lstatSync(absolute);
      if (stats.isSymbolicLink()) {
        entries.push(`${key}\0symlink\0${readlinkSync(absolute)}`);
      } else if (stats.isDirectory()) {
        entries.push(`${key}\0dir`);
        walk(absolute);
      } else {
        entries.push(
          `${key}\0file\0${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`,
        );
      }
    }
  };
  walk(root);
  return entries.join('\n');
}

let workerCounter = 0;

/** Trusted issuers default to this process's shared test issuer. */
type WorkerConfigInput =
  Omit<ApprovalAuthorityWorkerConfig, 'resultFile' | 'trustedIssuers'>
  & { trustedIssuers?: readonly RuntimeApprovalTrustedIssuer[] };

function writeWorkerConfig(
  root: string,
  config: WorkerConfigInput
): { configPath: string; resultFile: string } {
  mkdirSync(root, { recursive: true });
  const id = ++workerCounter;
  const configPath = join(root, `worker-${id}.json`);
  const resultFile = join(root, `worker-result-${id}.json`);
  // Only the public half crosses the process boundary.
  const trustedIssuers = config.trustedIssuers
    ?? [testTrustedIssuerConfig(createTestApprovalIssuer(), ['policy:test.approval.write:v1'])];
  writeFileSync(configPath, JSON.stringify({ ...config, trustedIssuers, resultFile }), 'utf8');
  return { configPath, resultFile };
}

function runWorker(
  root: string,
  config: WorkerConfigInput
): { status: number | null; report: ApprovalAuthorityWorkerResultReport | Record<string, unknown> } {
  const { configPath, resultFile } = writeWorkerConfig(root, config);
  const outcome = spawnSync(process.execPath, [workerPath, configPath], {
    encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.ok(existsSync(resultFile), outcome.stderr || 'approval worker produced no report');
  return {
    status: outcome.status,
    report: JSON.parse(readFileSync(resultFile, 'utf8')) as ApprovalAuthorityWorkerResultReport,
  };
}

function spawnWorker(
  root: string,
  config: WorkerConfigInput
): { ready: string | undefined; resultFile: string; done: Promise<number | null> } {
  const { configPath, resultFile } = writeWorkerConfig(root, config);
  const child = spawn(process.execPath, [workerPath, configPath], {
    stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
  });
  const done = new Promise<number | null>((resolve, reject) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!existsSync(resultFile)) reject(new Error(stderr || 'approval worker produced no report'));
      else resolve(code);
    });
  });
  return { ready: config.readyFile, resultFile, done };
}

function makeRequest(missionId = 'mission-approval-1'): RuntimeMissionRequest {
  return {
    missionId,
    product: 'auto_poster',
    action: 'test.approval.write',
    actor: { id: 'operator', kind: 'human' },
    tenant: { userId: 'owner', workspaceId: 'workspace', accountId: 'account' },
    input: { value: 'exact' },
    idempotencyKey: `idempotency:${missionId}`,
    approval: { approved: true, approvedBy: 'transient-caller' },
  };
}

/** One hour after HARNESS_OBSERVED_AT, with the two adjacent boundary instants. */
const EXPIRES_AT = '2026-08-01T01:00:00.000Z';
const BEFORE_BOUNDARY = '2026-08-01T00:59:59.999Z';
const AFTER_BOUNDARY = '2026-08-01T01:00:00.001Z';

/** Standalone observation used for pure contract and hash-material assertions. */
function expiringObservation(approvalExpiresAt: string | undefined) {
  return createRuntimeApprovalObservation({
    approvalRequestId: 'approval:expiry-contract',
    checkpointId: 'checkpoint:expiry-contract',
    missionId: 'mission-expiry-contract',
    operationId: 'approval-test:write',
    action: 'test.approval.write',
    stepId: 'step:test.approval.write',
    repositoryId: 'b'.repeat(64),
    expectedHead: 'c'.repeat(40),
    approvalPolicyId: 'policy:test.approval.write:v1',
    status: 'approved',
    approverId: 'founder',
    note: null,
    evidenceReferences: [{ evidenceId: 'handoff-evidence-v1', kind: 'artifact', sha256: 'a'.repeat(64) }],
    checkpointManifestHash: 'd'.repeat(64),
    observedAt: HARNESS_OBSERVED_AT,
    approvalExpiresAt,
  });
}

function makeAdapter() {
  const calls: RuntimeMissionRequest[] = [];
  const adapter: RuntimeMissionAdapter = {
    id: 'approval-authority-test-adapter',
    product: 'auto_poster',
    version: '1.0.0',
    actions: [{
      action: 'test.approval.write',
      description: 'approval-bound write',
      policyActionType: 'write',
      riskLevel: 'high',
      executionPolicy: 'requires_approval',
      requiresIdempotencyKey: true,
      downstreamOperationType: 'approval-test:write',
    }],
    async execute(request) {
      calls.push(request);
      return { ok: true, output: { executed: true } };
    },
  };
  return { adapter, calls };
}

describe('persisted approval checkpoint authority — contracts and lifecycle', () => {
  it('derives a stable checkout-local repository identity and exact clean HEAD', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const indexPath = join(harness.repositoryRoot, '.git', 'index');
    const headPath = join(harness.repositoryRoot, '.git', 'HEAD');
    const configPath = join(harness.repositoryRoot, '.git', 'config');
    const repositoryBytesBefore = [indexPath, headPath, configPath].map((path) => readFileSync(path));
    const first = inspectRuntimeApprovalRepository(harness.repositoryRoot);
    const second = inspectRuntimeApprovalRepository(harness.repositoryRoot);
    assert.deepEqual(second, first);
    assert.match(first.repositoryId, /^[0-9a-f]{64}$/);
    assert.match(first.head, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
    assert.equal(first.trackedDirty, false);
    assert.equal(first.untrackedDirty, false);
    assert.deepEqual(
      [indexPath, headPath, configPath].map((path) => readFileSync(path)),
      repositoryBytesBefore,
      'authority inspection must not mutate the index, HEAD, or repository config',
    );
  });

  it('does not invoke a repository-configured fsmonitor hook during read-only inspection', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const fixtureRoot = dirname(harness.repositoryRoot);
    const markerPath = join(fixtureRoot, 'fsmonitor-invoked.marker');
    const hookPath = join(
      fixtureRoot,
      process.platform === 'win32' ? 'fsmonitor-hook.cmd' : 'fsmonitor-hook.sh',
    );
    if (process.platform === 'win32') {
      writeFileSync(
        hookPath,
        `@echo off\r\n> "${markerPath}" echo invoked\r\nexit /b 0\r\n`,
        'utf8',
      );
    } else {
      writeFileSync(
        hookPath,
        `#!/bin/sh\n: > '${markerPath.replaceAll("'", "'\\''")}'\nexit 0\n`,
        'utf8',
      );
      chmodSync(hookPath, 0o700);
    }
    git(harness.repositoryRoot, ['config', 'core.fsmonitor', hookPath]);

    const inspection = inspectRuntimeApprovalRepository(harness.repositoryRoot);

    assert.equal(inspection.trackedDirty, false);
    assert.equal(inspection.untrackedDirty, false);
    assert.equal(existsSync(markerPath), false);
  });

  it('does not invoke the repository post-index-change hook while building the fresh index', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const markerPath = join(dirname(harness.repositoryRoot), 'post-index-change-invoked.marker');
    const hookPath = join(harness.repositoryRoot, '.git', 'hooks', 'post-index-change');
    const shellMarkerPath = markerPath.replaceAll('\\', '/').replaceAll("'", "'\\''");
    writeFileSync(hookPath, `#!/bin/sh\n: > '${shellMarkerPath}'\nexit 0\n`, 'utf8');
    chmodSync(hookPath, 0o700);

    const inspection = inspectRuntimeApprovalRepository(harness.repositoryRoot);

    assert.equal(inspection.trackedDirty, false);
    assert.equal(inspection.untrackedDirty, false);
    assert.equal(existsSync(markerPath), false, 'temporary-index inspection must use a trusted empty hooks path');
  });

  it('treats repository, directory, and configured global ignores as strict untracked conflicts', () => {
    const repositoryIgnore = createApprovalAuthorityHarness(nextCase());
    writeFileSync(join(repositoryIgnore.repositoryRoot, '.gitignore'), 'ignored.bin\nignored-dir/\n', 'utf8');
    git(repositoryIgnore.repositoryRoot, ['add', '--', '.gitignore']);
    git(repositoryIgnore.repositoryRoot, ['commit', '--quiet', '-m', 'bind strict ignore policy']);
    writeFileSync(join(repositoryIgnore.repositoryRoot, 'ignored.bin'), 'ignored but execution-visible\n', 'utf8');
    mkdirSync(join(repositoryIgnore.repositoryRoot, 'ignored-dir'));
    writeFileSync(join(repositoryIgnore.repositoryRoot, 'ignored-dir', 'nested.bin'), 'nested ignored state\n', 'utf8');
    const repositoryIgnoredState = inspectRuntimeApprovalRepository(repositoryIgnore.repositoryRoot);
    assert.equal(repositoryIgnoredState.trackedDirty, false);
    assert.equal(repositoryIgnoredState.untrackedDirty, true);

    const configuredIgnore = createApprovalAuthorityHarness(nextCase());
    const excludesPath = join(dirname(configuredIgnore.repositoryRoot), 'global-excludes');
    writeFileSync(excludesPath, '*.operator-local\n', 'utf8');
    git(configuredIgnore.repositoryRoot, ['config', 'core.excludesFile', excludesPath]);
    writeFileSync(join(configuredIgnore.repositoryRoot, 'runtime.operator-local'), 'ignored by configured excludes\n', 'utf8');
    const configuredIgnoredState = inspectRuntimeApprovalRepository(configuredIgnore.repositoryRoot);
    assert.equal(configuredIgnoredState.trackedDirty, false);
    assert.equal(configuredIgnoredState.untrackedDirty, true);
  });

  it('detects an absent intent-to-add index entry', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const intentPath = join(harness.repositoryRoot, 'intent-to-add.txt');
    writeFileSync(intentPath, 'intent\n', 'utf8');
    git(harness.repositoryRoot, ['add', '-N', '--', 'intent-to-add.txt']);
    rmSync(intentPath);

    const inspection = inspectRuntimeApprovalRepository(harness.repositoryRoot);
    assert.equal(inspection.trackedDirty, true);
  });

  it('refuses replacement refs and tracked submodules instead of authorizing alternate repository semantics', () => {
    const replaced = createApprovalAuthorityHarness(nextCase());
    const commitA = git(replaced.repositoryRoot, ['rev-parse', 'HEAD']);
    writeFileSync(join(replaced.repositoryRoot, 'authority.txt'), 'replacement authority fixture\n', 'utf8');
    git(replaced.repositoryRoot, ['add', '--', 'authority.txt']);
    git(replaced.repositoryRoot, ['commit', '--quiet', '-m', 'replacement target']);
    const commitB = git(replaced.repositoryRoot, ['rev-parse', 'HEAD']);
    git(replaced.repositoryRoot, ['replace', commitA, commitB]);
    git(replaced.repositoryRoot, ['reset', '--hard', '--quiet', commitA]);
    assert.throws(
      () => inspectRuntimeApprovalRepository(replaced.repositoryRoot),
      /replacement refs are unsupported/,
    );
    assert.equal(git(replaced.repositoryRoot, ['replace', '-l']), commitA, 'inspection must not mutate replace refs');

    const submodule = createApprovalAuthorityHarness(nextCase());
    const gitlinkCommit = git(submodule.repositoryRoot, ['rev-parse', 'HEAD']);
    git(submodule.repositoryRoot, ['update-index', '--add', '--cacheinfo', `160000,${gitlinkCommit},nested-runtime`]);
    git(submodule.repositoryRoot, ['commit', '--quiet', '-m', 'bind gitlink']);
    assert.throws(
      () => inspectRuntimeApprovalRepository(submodule.repositoryRoot),
      /submodules are unsupported/,
    );

    const stagedGitlink = createApprovalAuthorityHarness(nextCase());
    const stagedGitlinkCommit = git(stagedGitlink.repositoryRoot, ['rev-parse', 'HEAD']);
    git(stagedGitlink.repositoryRoot, ['config', 'diff.ignoreSubmodules', 'all']);
    git(stagedGitlink.repositoryRoot, [
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${stagedGitlinkCommit},staged-runtime`,
    ]);
    assert.equal(
      inspectRuntimeApprovalRepository(stagedGitlink.repositoryRoot).trackedDirty,
      true,
      'repository diff configuration must not hide a staged gitlink',
    );
  });

  it('ignores inherited Git environment that substitutes a clean alternate index', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const authorityPath = join(harness.repositoryRoot, 'authority.txt');
    const alternateIndexPath = join(dirname(harness.repositoryRoot), 'alternate-clean.index');
    writeFileSync(alternateIndexPath, readFileSync(join(harness.repositoryRoot, '.git', 'index')));

    writeFileSync(authorityPath, 'staged authority substitution\n', 'utf8');
    git(harness.repositoryRoot, ['add', '--', 'authority.txt']);
    writeFileSync(authorityPath, 'approval authority fixture\n', 'utf8');
    assert.equal(inspectRuntimeApprovalRepository(harness.repositoryRoot).trackedDirty, true);

    const substituted = spawnSync(
      'git',
      ['--no-optional-locks', '-C', harness.repositoryRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      {
        encoding: 'utf8', shell: false, windowsHide: true,
        env: { ...process.env, GIT_INDEX_FILE: alternateIndexPath, GIT_OPTIONAL_LOCKS: '0' },
      },
    );
    assert.equal(substituted.status, 0);
    assert.equal(substituted.stdout, '', 'the hostile inherited index would hide the real staged change');

    const previousIndex = process.env.GIT_INDEX_FILE;
    try {
      process.env.GIT_INDEX_FILE = alternateIndexPath;
      assert.equal(
        inspectRuntimeApprovalRepository(harness.repositoryRoot).trackedDirty,
        true,
        'authority inspection must use the checkout real index, not inherited Git state',
      );
    } finally {
      if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previousIndex;
    }
  });

  it('keeps using the bootstrap-pinned Git executable after caller PATH mutation', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const fixtureRoot = dirname(harness.repositoryRoot);
    const fakeBin = join(fixtureRoot, 'fake-bin');
    const markerPath = join(fixtureRoot, 'fake-git-invoked.marker');
    mkdirSync(fakeBin);
    const fakeGitPath = join(fakeBin, process.platform === 'win32' ? 'git.cmd' : 'git');
    if (process.platform === 'win32') {
      writeFileSync(fakeGitPath, `@echo off\r\n> "${markerPath}" echo invoked\r\nexit /b 1\r\n`, 'utf8');
    } else {
      writeFileSync(fakeGitPath, `#!/bin/sh\n: > '${markerPath.replaceAll("'", "'\\''")}'\nexit 1\n`, 'utf8');
      chmodSync(fakeGitPath, 0o700);
    }

    const previousPath = process.env.PATH;
    const previousPathExt = process.env.PATHEXT;
    try {
      process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ''}`;
      if (process.platform === 'win32') {
        process.env.PATHEXT = `.CMD;${previousPathExt ?? ''}`;
      }
      const inspection = inspectRuntimeApprovalRepository(harness.repositoryRoot);
      assert.equal(inspection.trackedDirty, false);
      assert.equal(inspection.untrackedDirty, false);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousPathExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = previousPathExt;
    }
    assert.equal(existsSync(markerPath), false);
  });

  it('keeps temporary index storage outside the repository after TEMP mutation', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const previousTemp = process.env.TEMP;
    const previousTmp = process.env.TMP;
    try {
      process.env.TEMP = harness.repositoryRoot;
      process.env.TMP = harness.repositoryRoot;
      const inspection = inspectRuntimeApprovalRepository(harness.repositoryRoot);
      assert.equal(inspection.trackedDirty, false);
      assert.equal(inspection.untrackedDirty, false);
    } finally {
      if (previousTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = previousTemp;
      if (previousTmp === undefined) delete process.env.TMP;
      else process.env.TMP = previousTmp;
    }
    assert.equal(
      readdirSync(harness.repositoryRoot).some((name) => name.startsWith('chanter-approval-index-')),
      false,
    );
  });

  it('removes its temporary index storage after successful and failed inspections', () => {
    const caseRoot = nextCase();

    // Positive control: a missing temporary root must fail closed at bootstrap.
    // This proves the child really derives its temporary root from the env set
    // below, so "the private root is empty afterward" is cleanup, not accident.
    const clean = createApprovalAuthorityHarness(caseRoot);
    const missingTemp = join(caseRoot, 'absent-temp');
    const control = inspectWithPrivateTemporaryRoot(clean.repositoryRoot, missingTemp);
    assert.match(control.stdout, /^threw:.*inspection storage is unavailable/i);

    const cleanTemp = join(caseRoot, 'clean-temp');
    mkdirSync(cleanTemp, { recursive: true });
    assert.equal(inspectWithPrivateTemporaryRoot(clean.repositoryRoot, cleanTemp).stdout, 'clean');
    assert.deepEqual(
      readdirSync(cleanTemp),
      [],
      'a successful inspection must leave no temporary index directory behind',
    );

    // Fail *after* the temporary index exists: the committed filter attribute is
    // only visible through the temporary HEAD index preflight, which runs inside
    // the block guarded by the cleanup `finally`.
    const failingRoot = nextCase();
    const failing = createApprovalAuthorityHarness(failingRoot);
    writeFileSync(join(failing.repositoryRoot, '.gitattributes'), 'authority.txt filter=approval-probe\n', 'utf8');
    git(failing.repositoryRoot, ['add', '--', '.gitattributes']);
    git(failing.repositoryRoot, ['commit', '--quiet', '-m', 'bind filter attribute']);
    git(failing.repositoryRoot, ['config', 'filter.approval-probe.clean', 'cat']);
    git(failing.repositoryRoot, ['config', 'filter.approval-probe.required', 'true']);
    rmSync(join(failing.repositoryRoot, '.gitattributes'));

    const failingTemp = join(failingRoot, 'failing-temp');
    mkdirSync(failingTemp, { recursive: true });
    assert.match(
      inspectWithPrivateTemporaryRoot(failing.repositoryRoot, failingTemp).stdout,
      /^threw:.*external clean filter/,
    );
    assert.deepEqual(
      readdirSync(failingTemp),
      [],
      'a failed inspection must not leak its temporary index directory',
    );
  });

  it('never mutates the inspected checkout during inspection or an approved execution', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-approval-mutation-safety');
    const baseline = fingerprintTree(harness.repositoryRoot);

    // Positive control: the fingerprint must cover `.git` and the worktree, and
    // must actually change when the checkout changes. Without this, an equality
    // assertion over an empty walk would pass while proving nothing.
    assert.ok(baseline.includes('.git/HEAD\0file\0'), 'fingerprint must cover .git internals');
    assert.ok(baseline.includes('authority.txt\0file\0'), 'fingerprint must cover the worktree');
    const control = createApprovalAuthorityHarness(nextCase());
    const controlBaseline = fingerprintTree(control.repositoryRoot);
    writeFileSync(join(control.repositoryRoot, 'authority.txt'), 'mutated\n', 'utf8');
    assert.notEqual(
      fingerprintTree(control.repositoryRoot),
      controlBaseline,
      'the fingerprint must detect a content change',
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      inspectRuntimeApprovalRepository(harness.repositoryRoot);
    }
    assert.equal(
      fingerprintTree(harness.repositoryRoot),
      baseline,
      'read-only inspection must not change repository or worktree content',
    );

    // The full checkpoint -> approval -> guarded resume lifecycle inspects the
    // checkout several more times and must stay equally non-mutating.
    const executed = await harness.executeApproved(request, registry, 'approval-test:write');
    assert.equal(executed.status, 'succeeded');
    assert.equal(calls.length, 1);
    assert.equal(
      fingerprintTree(harness.repositoryRoot),
      baseline,
      'an approved execution must persist authority outside the inspected checkout',
    );

    // Durable authority lives in the sibling state directory, never in the repository.
    assert.ok(existsSync(missionStateFile(harness.stateDir, '.approval-checkpoint')));
    assert.equal(existsSync(join(harness.repositoryRoot, '.git', 'ORIG_HEAD')), false);
  });

  it('does not trust assume-unchanged, skip-worktree, or cached stat metadata', () => {
    for (const flag of ['--assume-unchanged', '--skip-worktree'] as const) {
      const harness = createApprovalAuthorityHarness(nextCase());
      const authorityPath = join(harness.repositoryRoot, 'authority.txt');
      git(harness.repositoryRoot, ['update-index', flag, '--', 'authority.txt']);
      writeFileSync(authorityPath, `modified despite ${flag}\n`, 'utf8');
      assert.equal(
        inspectRuntimeApprovalRepository(harness.repositoryRoot).trackedDirty,
        true,
        `${flag} must not hide a tracked content change`,
      );
    }

    const harness = createApprovalAuthorityHarness(nextCase());
    const authorityPath = join(harness.repositoryRoot, 'authority.txt');
    const original = readFileSync(authorityPath, 'utf8');
    const originalStat = statSync(authorityPath);
    const replacement = original.replace('approval', 'modified');
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original));
    writeFileSync(authorityPath, replacement, 'utf8');
    utimesSync(authorityPath, originalStat.atime, originalStat.mtime);
    assert.equal(
      inspectRuntimeApprovalRepository(harness.repositoryRoot).trackedDirty,
      true,
      'same-length content with restored mtime must still be hashed from a fresh index',
    );
  });

  it('refuses external clean-filter attributes without invoking the filter process', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    writeFileSync(join(harness.repositoryRoot, '.gitattributes'), 'authority.txt filter=approval-probe\n', 'utf8');
    git(harness.repositoryRoot, ['add', '--', '.gitattributes']);
    git(harness.repositoryRoot, ['commit', '--quiet', '-m', 'bind filter attribute']);

    const fixtureRoot = dirname(harness.repositoryRoot);
    const markerPath = join(fixtureRoot, 'filter-invoked.marker');
    const filterScriptPath = join(fixtureRoot, 'filter-probe.cjs');
    writeFileSync(
      filterScriptPath,
      "const fs=require('node:fs');fs.writeFileSync(process.argv[2],'invoked');process.stdin.pipe(process.stdout);\n",
      'utf8',
    );
    const shellPath = (path: string) => path.replaceAll('\\', '/').replaceAll('"', '\\"');
    git(harness.repositoryRoot, [
      'config',
      'filter.approval-probe.clean',
      `"${shellPath(process.execPath)}" "${shellPath(filterScriptPath)}" "${shellPath(markerPath)}"`,
    ]);
    git(harness.repositoryRoot, ['config', 'filter.approval-probe.required', 'true']);

    assert.throws(
      () => inspectRuntimeApprovalRepository(harness.repositoryRoot),
      /external clean filter/,
    );
    assert.equal(existsSync(markerPath), false);
  });

  it('preflights committed filter attributes from the same temporary HEAD index used by status', () => {
    for (const mode of ['staged_delete', 'unstaged_delete', 'unstaged_override'] as const) {
      const harness = createApprovalAuthorityHarness(nextCase());
      writeFileSync(join(harness.repositoryRoot, '.gitattributes'), 'authority.txt filter=approval-probe\n', 'utf8');
      git(harness.repositoryRoot, ['add', '--', '.gitattributes']);
      git(harness.repositoryRoot, ['commit', '--quiet', '-m', 'bind filter attribute']);

      const fixtureRoot = dirname(harness.repositoryRoot);
      const markerPath = join(fixtureRoot, `${mode}-filter-invoked.marker`);
      const filterScriptPath = join(fixtureRoot, `${mode}-filter-probe.cjs`);
      writeFileSync(
        filterScriptPath,
        "const fs=require('node:fs');fs.writeFileSync(process.argv[2],'invoked');process.stdin.pipe(process.stdout);\n",
        'utf8',
      );
      const shellPath = (path: string) => path.replaceAll('\\', '/').replaceAll('"', '\\"');
      git(harness.repositoryRoot, [
        'config',
        'filter.approval-probe.clean',
        `"${shellPath(process.execPath)}" "${shellPath(filterScriptPath)}" "${shellPath(markerPath)}"`,
      ]);
      git(harness.repositoryRoot, ['config', 'filter.approval-probe.required', 'true']);

      const attributesPath = join(harness.repositoryRoot, '.gitattributes');
      if (mode === 'staged_delete') {
        git(harness.repositoryRoot, ['rm', '--quiet', '--', '.gitattributes']);
      } else if (mode === 'unstaged_delete') {
        rmSync(attributesPath);
      } else {
        writeFileSync(attributesPath, 'authority.txt -filter\n', 'utf8');
      }
      rmSync(markerPath, { force: true });

      assert.throws(
        () => inspectRuntimeApprovalRepository(harness.repositoryRoot),
        /external clean filter/,
      );
      assert.equal(existsSync(markerPath), false, `${mode} must not expose the committed filter to status`);
    }
  });

  it('fails closed on clean-filter driver names that collide with Git attribute sentinels', () => {
    for (const driver of ['unspecified', 'unset'] as const) {
      for (const view of ['worktree', 'temporary_head'] as const) {
        const harness = createApprovalAuthorityHarness(nextCase());
        writeFileSync(join(harness.repositoryRoot, '.gitattributes'), `authority.txt filter=${driver}\n`, 'utf8');
        git(harness.repositoryRoot, ['add', '--', '.gitattributes']);
        git(harness.repositoryRoot, ['commit', '--quiet', '-m', `bind ${driver} filter attribute`]);

        const fixtureRoot = dirname(harness.repositoryRoot);
        const markerPath = join(fixtureRoot, `${driver}-${view}-filter-invoked.marker`);
        const filterScriptPath = join(fixtureRoot, `${driver}-${view}-filter-probe.cjs`);
        writeFileSync(
          filterScriptPath,
          "const fs=require('node:fs');fs.writeFileSync(process.argv[2],'invoked');process.stdin.pipe(process.stdout);\n",
          'utf8',
        );
        const shellPath = (path: string) => path.replaceAll('\\', '/').replaceAll('"', '\\"');
        git(harness.repositoryRoot, [
          'config',
          `filter.${driver}.clean`,
          `"${shellPath(process.execPath)}" "${shellPath(filterScriptPath)}" "${shellPath(markerPath)}"`,
        ]);
        git(harness.repositoryRoot, ['config', `filter.${driver}.required`, 'true']);
        if (view === 'temporary_head') rmSync(join(harness.repositoryRoot, '.gitattributes'));

        assert.throws(
          () => inspectRuntimeApprovalRepository(harness.repositoryRoot),
          /ambiguous Git attribute sentinel/,
        );
        assert.equal(existsSync(markerPath), false, `${driver}/${view} must not execute its filter`);
      }
    }
  });

  it('publishes one immutable pending checkpoint and takes no execution claim', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest();
    const authority = harness.authorityFor(request, 'approval-test:write');

    const first = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    const second = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });

    assert.equal(first.status, 'approval_required');
    assert.equal(second.status, 'approval_required');
    assert.equal(first.approvalDecision.authority?.manifestHash, second.approvalDecision.authority?.manifestHash);
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    const manifest = harness.store.getApprovalCheckpointManifest(request.missionId);
    assert.ok(manifest);
    assert.deepEqual(decodeRuntimeApprovalCheckpointManifest(manifest), manifest);
  });

  it('resumes from persisted approval and executes exactly once with a bound claim', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-happy');

    const first = await harness.executeApproved(request, registry, 'approval-test:write');
    const second = await harness.executeApproved(request, registry, 'approval-test:write');

    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'duplicate');
    assert.equal(calls.length, 1);
    const manifest = harness.store.getApprovalCheckpointManifest(request.missionId);
    const observation = harness.store.getApprovalObservation(request.missionId);
    assert.ok(manifest && observation);
    const bindingHash = createApprovalAuthorityBindingHash(manifest, observation);
    const completed = harness.store.inspectDurableState?.(request.missionId).completed;
    assert.equal(completed?.binding.approvalAuthorityBindingHash, bindingHash);
    assert.equal(first.approvalDecision.approvedBy, 'founder');
  });

  it('reconstructs the durable store and run ledger before the approved resume', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-restart');
    const authority = await harness.approve(request, registry, 'approval-test:write');

    const reconstructedStore = createDurableIdempotencyStore({
      stateDir: harness.stateDir,
      ownerId: 'reconstructed-runtime',
    });
    const reconstructedLedger = createDurableMissionRunLedger({
      stateDir: harness.stateDir,
      ownerId: 'reconstructed-runtime',
    });
    const result = await executeMission(request, {
      registry,
      idempotencyStore: reconstructedStore,
      runLedger: reconstructedLedger,
      approvalAuthority: authority,
      approvalTrustStore: harness.trustStore,
    });

    assert.equal(result.status, 'succeeded');
    assert.equal(calls.length, 1);
    assert.ok(reconstructedStore.getByMissionId(request.missionId));
  });

  it('survives a real process boundary between checkpoint and approved resume', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const { adapter } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-process-restart');
    const baseAuthority = harness.authorityFor(request, 'approval-test:write');
    const effectDir = join(root, 'effects');

    const pending = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: baseAuthority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal(pending.status, 0);
    assert.equal((pending.report as ApprovalAuthorityWorkerResultReport).result.status, 'approval_required');
    assert.equal(existsSync(effectDir), false);

    const approvedAuthority = await harness.approve(request, registry, 'approval-test:write');
    const resumed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: approvedAuthority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal(resumed.status, 0);
    assert.equal((resumed.report as ApprovalAuthorityWorkerResultReport).result.status, 'succeeded');
    assert.equal(readdirSync(effectDir).length, 1);
  });

  it('gives exactly one of two competing resume processes execution authority', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const { adapter } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-concurrent-resume');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const effectDir = join(root, 'effects');
    const startFile = join(root, 'start');
    const firstReady = join(root, 'ready-1');
    const secondReady = join(root, 'ready-2');
    const common = {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed' as const,
      startFile,
    };
    const first = spawnWorker(root, { ...common, readyFile: firstReady });
    const second = spawnWorker(root, { ...common, readyFile: secondReady });
    for (let attempt = 0; attempt < 500 && !(existsSync(firstReady) && existsSync(secondReady)); attempt += 1) {
      await delay(10);
    }
    assert.ok(existsSync(firstReady) && existsSync(secondReady), 'both workers reached the concurrency gate');
    writeFileSync(startFile, 'start', 'utf8');
    assert.equal(await first.done, 0);
    assert.equal(await second.done, 0);
    const reports = [first, second].map((worker) =>
      JSON.parse(readFileSync(worker.resultFile, 'utf8')) as ApprovalAuthorityWorkerResultReport
    );
    const statuses = reports.map((report) => report.result.status);
    assert.equal(statuses.filter((status) => status === 'succeeded').length, 1);
    assert.ok(statuses.some((status) => status === 'duplicate' || status === 'unavailable'));
    assert.equal(readdirSync(effectDir).length, 1);
  });

  it('converges two same-authority checkpoint publishers on one stable pending checkpoint', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const request = makeRequest('mission-concurrent-same-checkpoint');
    const approvalAuthority = harness.authorityFor(request, 'approval-test:write');
    const effectDir = join(root, 'effects');
    const startFile = join(root, 'same-checkpoint-start');
    const firstReady = join(root, 'same-checkpoint-ready-1');
    const secondReady = join(root, 'same-checkpoint-ready-2');
    const common = {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority,
      effectDir,
      adapterMode: 'succeed' as const,
      startFile,
    };
    const first = spawnWorker(root, { ...common, readyFile: firstReady });
    const second = spawnWorker(root, { ...common, readyFile: secondReady });
    for (let attempt = 0; attempt < 500 && !(existsSync(firstReady) && existsSync(secondReady)); attempt += 1) {
      await delay(10);
    }
    assert.ok(existsSync(firstReady) && existsSync(secondReady), 'both checkpoint workers reached the gate');
    writeFileSync(startFile, 'start', 'utf8');
    assert.equal(await first.done, 0);
    assert.equal(await second.done, 0);

    const reports = [first, second].map((worker) =>
      JSON.parse(readFileSync(worker.resultFile, 'utf8')) as ApprovalAuthorityWorkerResultReport
    );
    assert.deepEqual(reports.map((report) => report.result.status), [
      'approval_required',
      'approval_required',
    ]);
    const manifestHashes = new Set(
      reports.map((report) => report.result.approvalDecision.authority?.manifestHash)
    );
    assert.equal(manifestHashes.size, 1);
    assert.ok(harness.store.getApprovalCheckpointManifest(request.missionId));
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    assert.equal(existsSync(effectDir), false);
  });

  it('publishes exactly one of two conflicting checkpoints across processes', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const request = makeRequest('mission-concurrent-checkpoint');
    const firstAuthority = harness.authorityFor(request, 'approval-test:write');
    const secondAuthority = {
      ...firstAuthority,
      checkpointId: `${firstAuthority.checkpointId}:competing`,
      approvalRequestId: `${firstAuthority.approvalRequestId}:competing`,
    };
    const effectDir = join(root, 'effects');
    const startFile = join(root, 'start');
    const firstReady = join(root, 'checkpoint-ready-1');
    const secondReady = join(root, 'checkpoint-ready-2');
    const common = {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      effectDir,
      adapterMode: 'succeed' as const,
      startFile,
    };
    const first = spawnWorker(root, {
      ...common,
      approvalAuthority: firstAuthority,
      readyFile: firstReady,
    });
    const second = spawnWorker(root, {
      ...common,
      approvalAuthority: secondAuthority,
      readyFile: secondReady,
    });
    for (let attempt = 0; attempt < 500 && !(existsSync(firstReady) && existsSync(secondReady)); attempt += 1) {
      await delay(10);
    }
    assert.ok(existsSync(firstReady) && existsSync(secondReady), 'both checkpoint publishers reached the gate');
    writeFileSync(startFile, 'start', 'utf8');
    assert.equal(await first.done, 0);
    assert.equal(await second.done, 0);

    const reports = [first, second].map((worker) =>
      JSON.parse(readFileSync(worker.resultFile, 'utf8')) as ApprovalAuthorityWorkerResultReport
    );
    const pending = reports.filter((report) => report.result.status === 'approval_required');
    const refused = reports.filter((report) => report.result.status === 'validation_failed');
    assert.equal(pending.length, 1);
    assert.equal(refused.length, 1);
    assert.ok([
      'RUNTIME_APPROVAL_CHECKPOINT_CONFLICT',
      'RUNTIME_APPROVAL_CHECKPOINT_MISMATCH',
    ].includes(refused[0]?.result.errors[0]?.code ?? ''));
    const persisted = harness.store.getApprovalCheckpointManifest(request.missionId);
    assert.ok(persisted);
    assert.ok([
      firstAuthority.checkpointId,
      secondAuthority.checkpointId,
    ].includes(persisted.checkpointId));
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    assert.equal(existsSync(effectDir), false);
  });

  it('recovers checkpoint publication after an abrupt process exit', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const { adapter } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-crash-checkpoint');
    const authority = harness.authorityFor(request, 'approval-test:write');
    const effectDir = join(root, 'effects');
    const crashed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
      failureBoundary: 'after_approval_checkpoint_persistence',
    });
    assert.equal(crashed.status, 86);
    assert.equal((crashed.report as { kind?: string }).kind, 'crash_marker');
    assert.ok(harness.store.getApprovalCheckpointManifest(request.missionId));
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    assert.equal(existsSync(effectDir), false);

    const approved = await harness.approve(request, registry, 'approval-test:write');
    const resumed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: approved,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal((resumed.report as ApprovalAuthorityWorkerResultReport).result.status, 'succeeded');
  });

  it('survives a real process crash immediately after immutable approval observation publication', () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const request = makeRequest('mission-crash-observation-publication');
    const baseAuthority = harness.authorityFor(request, 'approval-test:write');
    const effectDir = join(root, 'effects');

    const pending = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: baseAuthority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal(pending.status, 0);
    assert.equal((pending.report as ApprovalAuthorityWorkerResultReport).result.status, 'approval_required');
    const manifest = harness.store.getApprovalCheckpointManifest(request.missionId);
    assert.ok(manifest);
    const observation = signTestObservation(createRuntimeApprovalObservation({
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
      note: 'Approved immediately before the worker crash boundary.',
      evidenceReferences: baseAuthority.evidenceReferences,
      checkpointManifestHash: manifest.manifestHash,
      observedAt: '2026-08-01T00:00:30.000Z',
    }));
    const exactAuthority = {
      ...baseAuthority,
      manifestHash: manifest.manifestHash,
      observationHash: observation.observationHash,
    };

    const crashed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: exactAuthority,
      approvalObservation: observation,
      effectDir,
      adapterMode: 'succeed',
      failureBoundary: 'after_approval_observation_persistence',
    });
    assert.equal(crashed.status, 86);
    assert.equal((crashed.report as { kind?: string }).kind, 'crash_marker');
    assert.deepEqual(harness.store.getApprovalObservation(request.missionId), observation);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    assert.equal(existsSync(effectDir), false);

    const resumed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: exactAuthority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal(resumed.status, 0);
    assert.equal((resumed.report as ApprovalAuthorityWorkerResultReport).result.status, 'succeeded');
    assert.equal(readdirSync(effectDir).length, 1);

    const replayed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: exactAuthority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal(replayed.status, 0);
    assert.equal((replayed.report as ApprovalAuthorityWorkerResultReport).result.status, 'duplicate');
    assert.equal(readdirSync(effectDir).length, 1);
  });

  it('leaves a post-claim pre-guard crash explicitly fail-closed across restart', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const { adapter } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-crash-after-claim');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const effectDir = join(root, 'effects');
    const crashed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
      failureBoundary: 'after_claim_acquisition_before_approval_guard',
    });
    assert.equal(crashed.status, 86);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim?.state, 'active');
    assert.equal(existsSync(effectDir), false);

    const retry = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal((retry.report as ApprovalAuthorityWorkerResultReport).result.status, 'unavailable');
    assert.equal(existsSync(effectDir), false);
    const candidate = classifyReconciliationCandidate({
      state: harness.store.inspectDurableState!(request.missionId),
      runs: harness.runLedger.listRunsByMission(request.missionId),
    });
    assert.equal(candidate?.category, 'active_execution');
    assert.deepEqual(candidate?.supportedDecisions, []);
  });

  it('leaves refusal-evidence-before-release crash fail-closed and attributable', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const { adapter } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-crash-refusal-release');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'advance.txt'), 'advance\n', 'utf8');
    git(harness.repositoryRoot, ['add', '--', 'advance.txt']);
    git(harness.repositoryRoot, ['commit', '--quiet', '-m', 'advance before refusal crash']);
    const effectDir = join(root, 'effects');
    const crashed = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
      failureBoundary: 'after_approval_guard_refusal_evidence_before_claim_release',
    });
    assert.equal(crashed.status, 86);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim?.state, 'active');
    const executionRun = harness.runLedger.listRunsByMission(request.missionId)
      .find((run) => run.events.some((event) => event.type === 'claim_acquired'));
    assert.equal(executionRun?.events.at(-1)?.type, 'approval_authority_refused');
    assert.match(executionRun?.events.at(-1)?.approvalAuthority?.refusalSignature ?? '', /^[0-9a-f]{64}$/);
    assert.equal(existsSync(effectDir), false);

    const retry = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
    });
    assert.equal((retry.report as ApprovalAuthorityWorkerResultReport).result.status, 'unavailable');
    assert.equal(existsSync(effectDir), false);
  });

  it('refuses an advanced HEAD after claim acquisition and releases only that claim', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-head-advanced');
    const authority = await harness.approve(request, registry, 'approval-test:write');

    writeFileSync(join(harness.repositoryRoot, 'advanced.txt'), 'new commit\n', 'utf8');
    git(harness.repositoryRoot, ['add', '--', 'advanced.txt']);
    git(harness.repositoryRoot, ['commit', '--quiet', '-m', 'advance HEAD']);
    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });

    assert.equal(result.status, 'validation_failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_REPOSITORY_HEAD_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    const executionRun = harness.runLedger.listRunsByMission(request.missionId)
      .find((run) => run.events.some((event) => event.type === 'claim_acquired'));
    assert.deepEqual(executionRun?.events.slice(-2).map((event) => event.type), [
      'approval_authority_refused',
      'refused',
    ]);
  });

  it('refuses a moved-backward HEAD before adapter execution', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    writeFileSync(join(harness.repositoryRoot, 'second.txt'), 'second commit\n', 'utf8');
    git(harness.repositoryRoot, ['add', '--', 'second.txt']);
    git(harness.repositoryRoot, ['commit', '--quiet', '-m', 'second commit']);
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-head-backward');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    git(harness.repositoryRoot, ['reset', '--hard', '--quiet', 'HEAD^']);

    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(result.errors[0]?.code, 'RUNTIME_REPOSITORY_HEAD_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('refuses tracked and strict untracked dirt and safely permits a clean retry', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const trackedRequest = makeRequest('mission-tracked-dirty');
    const trackedAuthority = await harness.approve(trackedRequest, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'authority.txt'), 'modified\n', 'utf8');
    const tracked = await executeMission(trackedRequest, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: trackedAuthority,
    });
    assert.equal(tracked.errors[0]?.code, 'RUNTIME_REPOSITORY_TRACKED_DIRTY');
    assert.equal(harness.store.inspectDurableState?.(trackedRequest.missionId).claim, null);
    git(harness.repositoryRoot, ['checkout', '--quiet', '--', 'authority.txt']);

    const untrackedRequest = makeRequest('mission-untracked-dirty');
    const untrackedAuthority = await harness.approve(untrackedRequest, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'untracked.txt'), 'untracked\n', 'utf8');
    const untracked = await executeMission(untrackedRequest, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: untrackedAuthority,
    });
    assert.equal(untracked.errors[0]?.code, 'RUNTIME_REPOSITORY_UNTRACKED_DIRTY');
    assert.equal(harness.store.inspectDurableState?.(untrackedRequest.missionId).claim, null);
    rmSync(join(harness.repositoryRoot, 'untracked.txt'));

    const retried = await executeMission(untrackedRequest, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: untrackedAuthority,
    });
    assert.equal(retried.status, 'succeeded');
    assert.equal(calls.length, 1);
  });

  it('projects a successful pre-adapter abandon as a reconcilable unresolved run', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-refusal-abandon-recorded');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'strict-dirty.txt'), 'dirty before guard\n', 'utf8');

    const persistEvidence = harness.store.persistApprovalAuthorityEvidence.bind(harness.store);
    harness.store.persistApprovalAuthorityEvidence = (evidence) => {
      if (evidence.event === 'authority_refused') throw new Error('injected refusal evidence failure');
      return persistEvidence(evidence);
    };

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_EVIDENCE_UNAVAILABLE');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState!(request.missionId).claim?.state, 'unresolved');
    const run = harness.runLedger.listRunsByMission(request.missionId)
      .find((candidate) => candidate.execution);
    assert.equal(run?.state, 'unresolved');
    assert.equal(run?.events.at(-1)?.type, 'unresolved');
    assert.equal(classifyReconciliationCandidate({
      state: harness.store.inspectDurableState!(request.missionId),
      runs: harness.runLedger.listRunsByMission(request.missionId),
    })?.category, 'unresolved_execution');
  });

  it('falls back to a signed direct unresolved event when refusal projection alone fails', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-refusal-ledger-fallback');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'strict-dirty.txt'), 'dirty before guard\n', 'utf8');
    const failingLedger = {
      ...harness.runLedger,
      beginRun(input: Parameters<typeof harness.runLedger.beginRun>[0]) {
        const handle = harness.runLedger.beginRun(input);
        return {
          runId: handle.runId,
          record(transition: Parameters<typeof handle.record>[0]) {
            if (transition.type === 'approval_authority_refused') {
              throw new Error('injected refusal projection failure');
            }
            handle.record(transition);
          },
        };
      },
    };

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: failingLedger,
      approvalAuthority: authority,
      approvalTrustStore: harness.trustStore,
    });

    assert.equal(result.errors[0]?.code, 'RUNTIME_RUN_LEDGER_UNAVAILABLE');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState!(request.missionId).claim?.state, 'unresolved');
    const run = harness.runLedger.listRunsByMission(request.missionId)
      .find((candidate) => candidate.execution);
    assert.equal(run?.state, 'unresolved');
    assert.deepEqual(run?.events.slice(-2).map((event) => event.type), ['claim_acquired', 'unresolved']);
    assert.match(run?.events.at(-1)?.approvalAuthority?.refusalSignature ?? '', /^[0-9a-f]{64}$/);
  });

  it('normalizes a throwing exact refusal retirement into ownership-lost unresolved truth', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-refusal-retirement-throws');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'strict-dirty.txt'), 'dirty before guard\n', 'utf8');
    harness.store.retireClaim = () => {
      throw new Error('injected exact retirement failure');
    };

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState!(request.missionId).claim?.state, 'active');
    const run = harness.runLedger.listRunsByMission(request.missionId)
      .find((candidate) => candidate.execution);
    assert.equal(run?.state, 'unresolved');
    assert.equal(run?.events.at(-1)?.type, 'unresolved');
  });

  it('reports an unproven claim transition when refusal persistence and strict abandon both fail', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-refusal-abandon-unproven');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    writeFileSync(join(harness.repositoryRoot, 'strict-dirty.txt'), 'dirty before guard\n', 'utf8');

    const persistEvidence = harness.store.persistApprovalAuthorityEvidence.bind(harness.store);
    harness.store.persistApprovalAuthorityEvidence = (evidence) => {
      if (evidence.event === 'authority_refused') throw new Error('injected refusal evidence failure');
      return persistEvidence(evidence);
    };
    harness.store.abandonExecution = () => {
      throw new Error('injected exact-pin cleanup failure');
    };

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState!(request.missionId).claim?.state, 'active');
  });

  it('refuses a substituted checkout at the same path', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root);
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-substituted-repo');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const original = `${harness.repositoryRoot}-original`;
    const { renameSync } = await import('node:fs');
    renameSync(harness.repositoryRoot, original);
    const replacement = createApprovalAuthorityHarness(join(root, 'replacement'));
    renameSync(replacement.repositoryRoot, harness.repositoryRoot);

    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_REPOSITORY_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('rejects wrong authority hashes before claim acquisition', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-wrong-authority');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: { ...authority, observationHash: 'f'.repeat(64) },
    });
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_AUTHORITY_BINDING_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('refuses resume authority from another mission instead of creating a fresh checkpoint', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const approvedRequest = makeRequest('mission-authority-source');
    const approvedAuthority = await harness.approve(
      approvedRequest,
      registry,
      'approval-test:write',
    );
    const foreignRequest = makeRequest('mission-authority-target');

    const result = await executeMission(foreignRequest, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: approvedAuthority,
    });

    assert.equal(result.status, 'validation_failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_CHECKPOINT_MISSING');
    assert.equal(harness.store.getApprovalCheckpointManifest(foreignRequest.missionId), undefined);
    assert.equal(harness.store.inspectDurableState?.(foreignRequest.missionId).claim, null);
    assert.equal(calls.length, 0);
  });

  it('rejects mismatched operation, step, checkpoint, request, repository, HEAD, and policy authority', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-authority-tuple-mismatch');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const cases: Array<{
      name: string;
      authority: typeof authority;
      code: string;
    }> = [
      {
        name: 'operation',
        authority: { ...authority, operationId: 'approval-test:other-operation' },
        code: 'RUNTIME_APPROVAL_OPERATION_MISMATCH',
      },
      {
        name: 'step',
        authority: { ...authority, stepId: 'step:other-action' },
        code: 'RUNTIME_APPROVAL_STEP_MISMATCH',
      },
      {
        name: 'checkpoint',
        authority: { ...authority, checkpointId: 'checkpoint:other-mission' },
        code: 'RUNTIME_APPROVAL_CHECKPOINT_MISMATCH',
      },
      {
        name: 'request',
        authority: { ...authority, approvalRequestId: 'approval:other-mission' },
        code: 'RUNTIME_APPROVAL_REQUEST_MISMATCH',
      },
      {
        name: 'repository',
        authority: { ...authority, repositoryId: 'f'.repeat(64) },
        code: 'RUNTIME_APPROVAL_REPOSITORY_MISMATCH',
      },
      {
        name: 'HEAD',
        authority: { ...authority, expectedHead: '0'.repeat(40) },
        code: 'RUNTIME_APPROVAL_EXPECTED_HEAD_MISMATCH',
      },
      {
        name: 'policy',
        authority: { ...authority, approvalPolicyId: 'policy:other-action:v1' },
        code: 'RUNTIME_APPROVAL_POLICY_MISMATCH',
      },
      {
        name: 'evidence reference',
        authority: {
          ...authority,
          evidenceReferences: [{
            evidenceId: 'handoff-evidence-v1',
            kind: 'artifact',
            sha256: 'd'.repeat(64),
          }],
        },
        code: 'RUNTIME_APPROVAL_EVIDENCE_REFERENCE_MISMATCH',
      },
    ];

    for (const testCase of cases) {
      const result = await executeMission(request, {
        registry,
        idempotencyStore: harness.store,
        runLedger: harness.runLedger,
        approvalTrustStore: harness.trustStore,
        approvalAuthority: testCase.authority,
      });
      assert.equal(result.status, 'validation_failed', testCase.name);
      assert.equal(result.errors[0]?.code, testCase.code, testCase.name);
    }
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    assert.equal(calls.length, 0);
  });

  it('rejects mutated persisted checkpoint bytes through production decoding', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-mutated-checkpoint');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const missionsDir = join(harness.stateDir, 'missions');
    const checkpointFile = readdirSync(missionsDir).find((name) => name.endsWith('.approval-checkpoint'));
    assert.ok(checkpointFile);
    const checkpointPath = join(missionsDir, checkpointFile);
    const parsed = JSON.parse(readFileSync(checkpointPath, 'utf8')) as Record<string, unknown>;
    parsed.stepId = 'step:mutated';
    writeFileSync(checkpointPath, JSON.stringify(parsed), 'utf8');

    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_MANIFEST_HASH_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('rejects mutated persisted observation bytes through production decoding', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-mutated-observation');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const observationPath = missionStateFile(harness.stateDir, '.approval-observation');
    const parsed = JSON.parse(readFileSync(observationPath, 'utf8')) as Record<string, unknown>;
    parsed.note = 'Mutated after immutable publication.';
    writeFileSync(observationPath, JSON.stringify(parsed), 'utf8');

    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_OBSERVATION_HASH_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('refuses a recomputed observation whose evidence reference changed from the approved binding', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-mutated-evidence-binding');
    const authority = await harness.approve(request, registry, 'approval-test:write');
    const observation = harness.store.getApprovalObservation(request.missionId);
    assert.ok(observation);
    const {
      schemaVersion: _schemaVersion,
      observationHash: originalObservationHash,
      evidenceReferences: _evidenceReferences,
      ...observationDraft
    } = observation;
    const mutatedObservation = signTestObservation(createRuntimeApprovalObservation({
      ...observationDraft,
      evidenceReferences: [{
        evidenceId: 'handoff-evidence-v1',
        kind: 'artifact',
        sha256: 'c'.repeat(64),
      }],
    }));
    assert.notEqual(mutatedObservation.observationHash, originalObservationHash);
    writeFileSync(
      missionStateFile(harness.stateDir, '.approval-observation'),
      JSON.stringify(mutatedObservation),
      'utf8',
    );

    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(result.status, 'validation_failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_AUTHORITY_BINDING_MISMATCH');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('honors a rejected persisted observation and keeps its publication immutable', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-rejected-observation');
    const baseAuthority = harness.authorityFor(request, 'approval-test:write');
    const pending = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: baseAuthority,
    });
    assert.equal(pending.status, 'approval_required');
    const manifest = harness.store.getApprovalCheckpointManifest(request.missionId);
    assert.ok(manifest);
    const rejectedObservation = signTestObservation(createRuntimeApprovalObservation({
      approvalRequestId: manifest.approvalRequestId,
      checkpointId: manifest.checkpointId,
      missionId: manifest.missionId,
      operationId: manifest.operationId,
      action: manifest.action,
      stepId: manifest.stepId,
      repositoryId: manifest.repositoryId,
      expectedHead: manifest.expectedHead,
      approvalPolicyId: manifest.approvalPolicyId,
      status: 'rejected',
      approverId: null,
      note: 'Founder rejected this exact checkpoint.',
      evidenceReferences: baseAuthority.evidenceReferences,
      checkpointManifestHash: manifest.manifestHash,
      observedAt: '2026-08-01T00:01:00.000Z',
    }));
    assert.equal(harness.store.persistApprovalObservation(rejectedObservation).status, 'published');
    assert.equal(harness.store.persistApprovalObservation(rejectedObservation).status, 'replayed');
    const approvedConflict = signTestObservation(createRuntimeApprovalObservation({
      ...rejectedObservation,
      status: 'approved',
      approverId: 'different-approver',
      note: 'This conflicting observation must not replace rejection.',
      observedAt: '2026-08-01T00:02:00.000Z',
    }));
    assert.equal(harness.store.persistApprovalObservation(approvedConflict).status, 'conflict');

    const result = await executeMission(request, {
      registry, idempotencyStore: harness.store, runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: {
        ...baseAuthority,
        manifestHash: manifest.manifestHash,
        observationHash: rejectedObservation.observationHash,
      },
    });
    assert.equal(result.status, 'denied');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_REJECTED');
    assert.equal(result.approvalDecision.approved, false);
    assert.equal(result.approvalDecision.authority?.state, 'rejected');
    assert.equal(calls.length, 0);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
  });

  it('uses the repository half-open expiry boundary and agrees with temporal authority', () => {
    const observation = expiringObservation(EXPIRES_AT);
    // Repository truth: src/temporalAuthority.ts evaluates
    // `evaluatedMs >= Date.parse(approvalExpiresAt)`, pinned by the existing
    // test "treats approval expiry as an exact now >= boundary". Validity is
    // therefore the half-open interval [observedAt, approvalExpiresAt).
    const cases: readonly (readonly [string, boolean])[] = [
      [BEFORE_BOUNDARY, false],
      [EXPIRES_AT, true],
      [AFTER_BOUNDARY, true],
    ];
    for (const [instant, expectedExpired] of cases) {
      assert.equal(
        isRuntimeApprovalObservationExpired(observation, Date.parse(instant)),
        expectedExpired,
        `${instant} must be ${expectedExpired ? 'expired' : 'live'}`,
      );
      // The pre-existing temporal authority must reach the same verdict at the
      // same instant, so approval expiry has exactly one boundary rule.
      const policy = {
        schemaVersion: TEMPORAL_AUTHORITY_SCHEMA_VERSION,
        submittedAt: HARNESS_OBSERVED_AT,
        maxAttempts: 3,
      } as const;
      const temporal = evaluateTemporalEligibilityV1({
        operation: 'claim',
        policy,
        authorizationRequired: true,
        authorization: {
          authorizationId: 'authorization-approval-expiry',
          authorizationVersion: 1,
          approvedAt: HARNESS_OBSERVED_AT,
          approvalExpiresAt: EXPIRES_AT,
          approvedPolicyHash: createTemporalPolicyBindingHash(
            TEMPORAL_AUTHORITY_FIXTURES_V1.missionPayloadHash,
            policy,
          ),
        },
        missionPayloadHash: TEMPORAL_AUTHORITY_FIXTURES_V1.missionPayloadHash,
        state: {
          attemptCount: 0, nextAttemptAt: null, leaseOwner: null, leaseToken: null,
          leaseExpiresAt: null, terminalAt: null, terminalReason: null,
        },
        stateRevision: 'revision-001',
        evaluatedAt: instant,
      });
      assert.equal(
        temporal.eligible === false && temporal.reason === 'approval_expired',
        expectedExpired,
        `temporal authority must agree at ${instant}`,
      );
    }

    // An observation with no bound never expires, matching that evaluator's
    // treatment of an absent authorization.
    const unbounded = expiringObservation(undefined);
    assert.equal(unbounded.approvalExpiresAt, undefined);
    assert.equal(isRuntimeApprovalObservationExpired(unbounded, Date.parse(AFTER_BOUNDARY)), false);
  });

  it('binds expiry into the observation hash without disturbing unbounded records', () => {
    const unbounded = expiringObservation(undefined);
    // An explicitly undefined expiry means unbounded, and must hash identically
    // to an observation that never mentioned the field.
    assert.equal(expiringObservation(undefined).observationHash, unbounded.observationHash);
    // Expiry is inside the content hash, so it cannot be edited after approval.
    const bounded = expiringObservation(EXPIRES_AT);
    assert.notEqual(bounded.observationHash, unbounded.observationHash);
    assert.notEqual(expiringObservation(AFTER_BOUNDARY).observationHash, bounded.observationHash);
    // Tampering with the persisted expiry is caught by production decoding.
    assert.throws(
      () => decodeRuntimeApprovalObservation({ ...bounded, approvalExpiresAt: AFTER_BOUNDARY }),
      /observationHash/,
    );
    // Contract violations fail closed rather than becoming a live approval.
    for (const invalid of [HARNESS_OBSERVED_AT, '2026-07-31T23:59:59.999Z']) {
      assert.throws(() => expiringObservation(invalid), /strictly later than observedAt/);
    }
    assert.throws(() => expiringObservation('2026-08-01T01:00:00Z'), /canonical UTC/);
  });

  it('executes an approved authority that has not expired', async () => {
    const harness = createApprovalAuthorityHarness(nextCase(), {
      clock: new FakeTemporalClock(BEFORE_BOUNDARY),
      approvalExpiresAt: EXPIRES_AT,
    });
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-expiry-live');

    const result = await harness.executeApproved(request, registry, 'approval-test:write');

    assert.equal(result.status, 'succeeded');
    assert.equal(result.approvalDecision.authority?.state, 'approved');
    assert.equal(calls.length, 1);
    const observation = harness.store.getApprovalObservation(request.missionId);
    assert.equal(observation?.approvalExpiresAt, EXPIRES_AT);
  });

  it('refuses a resume whose approval expired, exactly at the boundary and after it', async () => {
    for (const instant of [EXPIRES_AT, AFTER_BOUNDARY]) {
      const harness = createApprovalAuthorityHarness(nextCase(), {
        clock: new FakeTemporalClock(instant),
        approvalExpiresAt: EXPIRES_AT,
      });
      const { adapter, calls } = makeAdapter();
      const registry = createMissionAdapterRegistry([adapter]);
      const request = makeRequest(`mission-expired-${Date.parse(instant)}`);

      const result = await harness.executeApproved(request, registry, 'approval-test:write');

      assert.equal(result.status, 'denied', `${instant} must refuse`);
      assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_EXPIRED');
      assert.equal(result.approvalDecision.approved, false);
      assert.equal(calls.length, 0);
      // An expired approval must never take execution authority.
      assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
      assert.equal(harness.store.inspectDurableState?.(request.missionId).completed, null);
    }
  });

  it('refuses at the guard when the approval expires after the claim is held', async () => {
    const clock = new FakeTemporalClock(BEFORE_BOUNDARY);
    const harness = createApprovalAuthorityHarness(nextCase(), {
      clock,
      approvalExpiresAt: EXPIRES_AT,
      executeOverrides: {
        // Expire the approval after the durable claim exists and before the
        // guard runs, so only the authoritative decision point can catch it.
        failureInjector: (boundary) => {
          if (boundary === 'after_claim_acquisition_before_approval_guard') {
            clock.setWallInstant(EXPIRES_AT);
          }
        },
      },
    });
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-expired-mid-flight');

    const result = await harness.executeApproved(request, registry, 'approval-test:write');

    assert.equal(result.status, 'validation_failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_EXPIRED');
    assert.equal(calls.length, 0);
    assert.equal(result.approvalDecision.authority?.state, 'refused');
    // Only the exact unexecuted claim is released; no new terminal state exists.
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    const executionRun = harness.runLedger.listRunsByMission(request.missionId)
      .find((run) => run.events.some((event) => event.type === 'claim_acquired'));
    assert.deepEqual(executionRun?.events.slice(-2).map((event) => event.type), [
      'approval_authority_refused',
      'refused',
    ]);
    assert.equal(executionRun?.state, 'refused');
    // The refusal is attributable to content-addressed expiry evidence.
    const refusal = executionRun?.events.at(-2)?.approvalAuthority?.refusalSignature;
    assert.ok(refusal);
    assert.equal(harness.store.getApprovalAuthorityEvidence(refusal)?.code, 'APPROVAL_EXPIRED');
  });

  it('cannot revive an expired approval across a real process restart', async () => {
    const root = nextCase();
    const harness = createApprovalAuthorityHarness(root, {
      clock: new FakeTemporalClock(BEFORE_BOUNDARY),
      approvalExpiresAt: EXPIRES_AT,
    });
    const { adapter } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-expired-restart');
    // The approval is live here: the checkpoint and observation are published
    // by a process that has not yet reached expiry.
    const authority = await harness.approve(request, registry, 'approval-test:write');
    assert.equal(harness.store.getApprovalObservation(request.missionId)?.approvalExpiresAt, EXPIRES_AT);

    const effectDir = join(root, 'effects');
    const { report } = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
      evaluationInstant: AFTER_BOUNDARY,
    });

    assert.equal((report as ApprovalAuthorityWorkerResultReport).kind, 'result');
    const result = (report as ApprovalAuthorityWorkerResultReport).result;
    assert.equal(result.status, 'denied');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_EXPIRED');
    assert.equal(existsSync(effectDir), false, 'an expired approval must produce no effect');
    assert.equal(harness.store.inspectDurableState?.(request.missionId).claim, null);
    assert.equal(harness.store.inspectDurableState?.(request.missionId).completed, null);

    // A second restart cannot revive it either.
    const second = runWorker(root, {
      stateDir: harness.stateDir,
      repositoryRoot: harness.repositoryRoot,
      request,
      approvalAuthority: authority,
      effectDir,
      adapterMode: 'succeed',
      evaluationInstant: AFTER_BOUNDARY,
    });
    assert.equal((second.report as ApprovalAuthorityWorkerResultReport).result.status, 'denied');
    assert.equal(existsSync(effectDir), false);
  });

  it('rejects unknown fields and conflicting immutable checkpoint publication', () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const request = makeRequest('mission-contract-conflict');
    const authority = harness.authorityFor(request, 'approval-test:write');
    const manifest = createRuntimeApprovalCheckpointManifest({
      missionId: request.missionId,
      operationId: authority.operationId,
      action: request.action,
      stepId: authority.stepId,
      checkpointId: authority.checkpointId,
      repositoryId: authority.repositoryId,
      repositoryRoot: authority.repositoryRoot,
      expectedHead: authority.expectedHead,
      cleanStatePolicy: authority.cleanStatePolicy,
      approvalRequestId: authority.approvalRequestId,
      approvalPolicyId: authority.approvalPolicyId,
      idempotencyKey: request.idempotencyKey!,
      payloadHash: 'b'.repeat(64),
      evidenceReferences: authority.evidenceReferences,
      createdAt: '2026-08-01T00:00:00.000Z',
    });
    assert.equal(harness.store.persistApprovalCheckpointManifest(manifest).status, 'published');
    const { schemaVersion: _schemaVersion, manifestHash: _manifestHash, ...manifestDraft } = manifest;
    const conflicting = createRuntimeApprovalCheckpointManifest({
      ...manifestDraft,
      checkpointId: `${manifest.checkpointId}:other`,
    });
    assert.equal(harness.store.persistApprovalCheckpointManifest(conflicting).status, 'conflict');
    assert.throws(() => decodeRuntimeApprovalCheckpointManifest({ ...manifest, unexpected: true }));
    assert.throws(() => createRuntimeApprovalAuthorityEvidence({
      event: 'authority_refused',
      code: 'APPROVAL_REPOSITORY_TRACKED_DIRTY',
      missionId: manifest.missionId,
      operationId: manifest.operationId,
      action: manifest.action,
      stepId: manifest.stepId,
      checkpointId: manifest.checkpointId,
      approvalRequestId: manifest.approvalRequestId,
      repositoryId: manifest.repositoryId,
      expectedHead: manifest.expectedHead,
      observedHead: null,
      trackedDirty: null,
      untrackedDirty: null,
      manifestHash: manifest.manifestHash,
      observationHash: null,
      approvalAuthorityBindingHash: null,
      evidenceReferences: manifest.evidenceReferences,
    }));
  });

  it('fails closed when transient approval has no persisted authority', async () => {
    const { adapter, calls } = makeAdapter();
    const result = await executeMission(makeRequest('mission-legacy'), {
      registry: createMissionAdapterRegistry([adapter]),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_PERSISTED_AUTHORITY_REQUIRED');
    assert.equal(calls.length, 0);
  });

  it('fails closed for in-memory, non-claim, missing-ledger, and missing-key approval execution', async () => {
    const harness = createApprovalAuthorityHarness(nextCase());
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-nondurable');
    const authority = harness.authorityFor(request, 'approval-test:write');

    const inMemory = await executeMission(request, {
      registry,
      idempotencyStore: createInMemoryIdempotencyStore(),
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(inMemory.errors[0]?.code, 'RUNTIME_APPROVAL_DURABLE_STORE_REQUIRED');

    const durable = harness.store;
    const nonClaimStore = {
      approvalAuthorityCapability: durable.approvalAuthorityCapability,
      getByMissionId: durable.getByMissionId,
      set: durable.set,
      getApprovalCheckpointManifest: durable.getApprovalCheckpointManifest,
      persistApprovalCheckpointManifest: durable.persistApprovalCheckpointManifest,
      getApprovalObservation: durable.getApprovalObservation,
      persistApprovalObservation: durable.persistApprovalObservation,
      getApprovalAuthorityEvidence: durable.getApprovalAuthorityEvidence,
      persistApprovalAuthorityEvidence: durable.persistApprovalAuthorityEvidence,
    };
    const nonClaim = await executeMission(request, {
      registry,
      idempotencyStore: nonClaimStore,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: authority,
    });
    assert.equal(nonClaim.errors[0]?.code, 'RUNTIME_APPROVAL_CLAIM_STORE_REQUIRED');

    const noLedger = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      approvalAuthority: authority,
    });
    assert.equal(noLedger.errors[0]?.code, 'RUNTIME_APPROVAL_RUN_LEDGER_REQUIRED');

    const missingKeyRequest = { ...request, missionId: 'mission-missing-key', idempotencyKey: undefined };
    const missingKey = await executeMission(missingKeyRequest, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalTrustStore: harness.trustStore,
      approvalAuthority: harness.authorityFor(missingKeyRequest, 'approval-test:write'),
    });
    assert.equal(missingKey.errors[0]?.code, 'MISSING_IDEMPOTENCY_KEY');
    assert.equal(calls.length, 0);
  });
});
