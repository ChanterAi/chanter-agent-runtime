/**
 * CHANTER Agent Runtime — durable unknown-outcome reconciliation (P0).
 *
 * One privileged decision, applied at most once, against exactly the state it
 * was made about.
 *
 * Exclusivity uses the same primitive the claim store and run ledger already
 * rely on: `link`, which is atomic and *exclusive* — it either creates the path
 * or fails with EEXIST, and never replaces an existing file. `rename` appears
 * nowhere in this module. A per-mission `pending` file is therefore both the
 * reconciliation lock and the decision intent, and the immutable resolution
 * record is published the same way, so a resolution id can never be silently
 * rewritten to mean something else.
 *
 * The algorithm, and why each step is where it is:
 *
 *   1. validate the envelope                     nothing privileged happens on bad input
 *   2. an applied record already exists?         idempotent replay, no second mutation
 *   3. classify the mission                      builds the intent
 *   4. exclusive-create `pending`                serializes conflicting reconcilers
 *   5. re-classify *under the lock* and          the optimistic-concurrency check: a
 *      re-verify the observation token           decision made about state that has since
 *                                                moved is stale and cannot apply
 *   6. apply the mutation (idempotent + CAS)     the only place authority changes
 *   7. publish the immutable applied record      the audit evidence
 *   8. append the ledger projection              a failure here is a warning, never a retry
 *   9. remove `pending`                          releases exclusivity, keeps evidence
 *
 * Recovery. A process that dies between 4 and 9 leaves `pending` behind. The
 * next call for that mission finds it and *forward-completes* it from its
 * immutable intent — the same resolution, re-applied idempotently — before
 * evaluating its own decision. That is why a crashed reconciler cannot wedge a
 * mission, and why no timeout, lease or liveness heuristic is needed anywhere
 * here. Step 6 is idempotent by construction and every claim mutation is a
 * compare-and-set on the exact observed claim id, so re-running it converges
 * instead of double-applying.
 *
 * P0 refuses to release an *active* claim. See `classifyReconciliationCandidate`
 * for the reasoning: there is no owner-liveness proof available, so the release
 * would rest on an unverifiable assertion whose failure mode is a duplicate side
 * effect. That is the one thing this runtime does not trade away.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';

import { redactJsonValue, redactText } from './redaction.js';
import type { JsonValue } from './types.js';
import type {
  RuntimeMissionIdempotencyStore,
  RuntimeMissionResult,
  RuntimeMissionDurableStateView,
} from './missions.js';
import type {
  RuntimeMissionRunEventType,
  RuntimeMissionRunLedger,
  RuntimeMissionRunReconciliationRef,
} from './missionRunLedger.js';
import {
  RUNTIME_RECONCILIATION_DEFAULT_LIMIT,
  RUNTIME_RECONCILIATION_MAX_LIMIT,
  RUNTIME_RECONCILIATION_MAX_TEXT,
  classifyReconciliationCandidate,
  createReconciliationEnvelopeDigest,
  createReconciliationResultDigest,
  validateReconciliationDecision,
  type RuntimeMissionReconciler,
  type RuntimeReconciliationCandidate,
  type RuntimeReconciliationDecision,
  type RuntimeReconciliationErrorCode,
  type RuntimeReconciliationEvidence,
  type RuntimeReconciliationOutcome,
  type RuntimeReconciliationOutcomeKind,
  type RuntimeReconciliationRecord,
} from './missionReconciliation.js';

/** Bumped only when the on-disk layout changes. Unknown versions fail closed. */
export const RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION = 'runtime-mission-reconciliation-v1';

/** Default upper bound for one reconciliation file. Oversized state fails closed. */
export const RUNTIME_MISSION_RECONCILIATION_DEFAULT_MAX_RECORD_BYTES = 262_144;

/** Controlled crash points, used only by tests to prove restart recovery. */
export type RuntimeReconciliationBoundary =
  | 'after_decision_intent_before_mutation'
  | 'after_mutation_before_applied_record'
  | 'after_applied_record_before_ledger';

export type RuntimeMissionReconciliationErrorCode =
  | 'RUNTIME_RECONCILIATION_STATE_DIR_INVALID'
  | 'RUNTIME_RECONCILIATION_STATE_DIR_UNAVAILABLE'
  | 'RUNTIME_RECONCILIATION_PATH_ESCAPE'
  | 'RUNTIME_RECONCILIATION_INVALID_IDENTITY'
  | 'RUNTIME_RECONCILIATION_NOT_A_FILE'
  | 'RUNTIME_RECONCILIATION_SYMLINK'
  | 'RUNTIME_RECONCILIATION_RECORD_OVERSIZED'
  | 'RUNTIME_RECONCILIATION_RECORD_UNREADABLE'
  | 'RUNTIME_RECONCILIATION_RECORD_MALFORMED'
  | 'RUNTIME_RECONCILIATION_RECORD_UNKNOWN_SCHEMA'
  | 'RUNTIME_RECONCILIATION_RECORD_INTEGRITY_FAILED'
  | 'RUNTIME_RECONCILIATION_RECORD_TOO_LARGE_TO_WRITE'
  | 'RUNTIME_RECONCILIATION_WRITE_FAILED'
  | 'RUNTIME_RECONCILIATION_LOCK_CONFLICT';

/** Typed, bounded reconciliation-state failure. Never carries raw file contents. */
export class RuntimeMissionReconciliationError extends Error {
  readonly code: RuntimeMissionReconciliationErrorCode;

  constructor(code: RuntimeMissionReconciliationErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeMissionReconciliationError';
    this.code = code;
  }
}

export interface DurableMissionReconcilerOptions {
  /** May be the same directory the claim store and run ledger already use. */
  stateDir: string;
  store: RuntimeMissionIdempotencyStore;
  ledger: RuntimeMissionRunLedger;
  maxRecordBytes?: number;
  ownerId?: string;
  /** Test-only crash points. Never used in normal operation. */
  failureInjector?: (boundary: RuntimeReconciliationBoundary, resolutionId: string) => void;
}

// ---------------------------------------------------------------------------
// Canonical serialization, integrity, bounding
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(',')}}`;
}

function digestOf(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/** Redaction runs first so a secret cannot survive by being pushed past the cut. */
function boundedText(value: string): string {
  const redacted = redactText(value);
  return redacted.length <= RUNTIME_RECONCILIATION_MAX_TEXT
    ? redacted
    : `${redacted.slice(0, RUNTIME_RECONCILIATION_MAX_TEXT)}…[truncated]`;
}

function boundEvidence(evidence: RuntimeReconciliationEvidence[]): RuntimeReconciliationEvidence[] {
  return evidence.map((item) => ({
    type: item.type,
    label: boundedText(item.label),
    detail: boundedText(item.detail),
    ...(item.source !== undefined ? { source: boundedText(item.source) } : {}),
  }));
}

/** The authoritative result is redacted before it is digested or persisted. */
function redactResult(result: RuntimeMissionResult): RuntimeMissionResult {
  return redactJsonValue(result as unknown as JsonValue) as unknown as RuntimeMissionResult;
}

/** Fingerprint of exactly the durable authority state, for before/after evidence. */
function fingerprintState(state: RuntimeMissionDurableStateView): string {
  return digestOf({
    missionId: state.missionId,
    claimId: state.claim?.claimId ?? null,
    claimState: state.claim?.state ?? null,
    resultDigest: state.completed ? createReconciliationResultDigest(state.completed.result) : null,
  });
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  return isPlainObject(error) && typeof error.code === 'string' ? error.code : undefined;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or owned by another process. Nothing durable depends on it.
  }
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_STATE_DIR_UNAVAILABLE',
      `Unable to open a durable reconciliation directory (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

function stageFile(directory: string, contents: string): string {
  const tempPath = join(directory, `${randomUUID()}.tmp`);
  try {
    const fd = openSync(tempPath, 'wx', 0o600);
    try {
      writeFileSync(fd, contents, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    removeQuietly(tempPath);
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_WRITE_FAILED',
      `Unable to stage durable reconciliation state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
  return tempPath;
}

/** Publishes staged bytes without ever replacing an existing file. */
function publishExclusive(stagedPath: string, targetPath: string): 'published' | 'exists' {
  try {
    linkSync(stagedPath, targetPath);
    return 'published';
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') return 'exists';
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_WRITE_FAILED',
      `Unable to publish durable reconciliation state (${errnoCode(error) ?? 'unknown error'}). `
      + 'The state directory must support hard links within itself.'
    );
  }
}

function readStateFile(path: string, maxBytes: number): string | undefined {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_UNREADABLE',
      `Unable to stat durable reconciliation state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
  if (stats.isSymbolicLink()) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_SYMLINK',
      'Durable reconciliation path is a symbolic link or junction, which is never followed.'
    );
  }
  if (!stats.isFile()) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_NOT_A_FILE',
      'Durable reconciliation path is not a regular file.'
    );
  }
  if (stats.size > maxBytes) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_OVERSIZED',
      `Durable reconciliation state is ${stats.size} bytes, above the ${maxBytes} byte bound.`
    );
  }
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_UNREADABLE',
      `Unable to read durable reconciliation state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

function listDirectory(path: string): string[] {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_SYMLINK',
        'Durable reconciliation directory is a symbolic link or junction, which is never followed.'
      );
    }
    if (!stats.isDirectory()) {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_NOT_A_FILE',
        'Durable reconciliation directory path is not a directory.'
      );
    }
    return readdirSync(path);
  } catch (error) {
    if (error instanceof RuntimeMissionReconciliationError) throw error;
    if (errnoCode(error) === 'ENOENT') return [];
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_UNREADABLE',
      `Unable to list durable reconciliation state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

function parseSigned(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_MALFORMED',
      'Durable reconciliation state is not valid JSON.'
    );
  }
  if (!isPlainObject(parsed)) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_MALFORMED',
      'Durable reconciliation state is not a JSON object.'
    );
  }
  if (parsed.schemaVersion !== RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_UNKNOWN_SCHEMA',
      'Durable reconciliation state declares an unsupported schema version; expected '
      + `${RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION}.`
    );
  }
  const { digest, ...signed } = parsed;
  if (typeof digest !== 'string' || digest !== digestOf(signed)) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_RECORD_INTEGRITY_FAILED',
      'Durable reconciliation state failed its integrity digest.'
    );
  }
  return signed;
}

// ---------------------------------------------------------------------------
// On-disk shapes
// ---------------------------------------------------------------------------

/** The reconciliation lock and the immutable decision intent, in one file. */
interface PendingIntentFile {
  schemaVersion: string;
  /** File discriminator. Distinct from `decision.kind`, which is the decision. */
  recordKind: 'reconciliation-intent';
  resolutionId: string;
  missionId: string;
  decision: RuntimeReconciliationDecision;
  envelopeDigest: string;
  /** The exact claim this decision expects to retire, if any. */
  claimId: string | null;
  executionRunId: string | null;
  /** Digest of the redacted authoritative result, for `confirm_completed`. */
  resultDigest: string | null;
  category: RuntimeReconciliationCandidate['category'];
  beforeFingerprint: string;
  ownerId: string;
  acquiredAt: string;
}

function hashFor(domain: string, value: string): string {
  return createHash('sha256').update(`${domain} ${value}`).digest('hex');
}

// ---------------------------------------------------------------------------
// Reconciler
// ---------------------------------------------------------------------------

/**
 * Creates a durable reconciler over an existing claim store and run ledger.
 *
 * The store must expose the reconciliation seam (`inspectDurableState`,
 * `persistReconciledResult`, `retireClaim`); a store without it is reported as
 * unsupported rather than reconciled through a weaker path.
 */
export function createDurableMissionReconciler(
  options: DurableMissionReconcilerOptions
): RuntimeMissionReconciler {
  if (typeof options.stateDir !== 'string' || options.stateDir.trim().length === 0) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_STATE_DIR_INVALID',
      'stateDir must be a non-empty path.'
    );
  }
  const maxRecordBytes = options.maxRecordBytes ?? RUNTIME_MISSION_RECONCILIATION_DEFAULT_MAX_RECORD_BYTES;
  if (!Number.isInteger(maxRecordBytes) || maxRecordBytes <= 0) {
    throw new RuntimeMissionReconciliationError(
      'RUNTIME_RECONCILIATION_STATE_DIR_INVALID',
      'maxRecordBytes must be a positive integer.'
    );
  }
  const { store, ledger } = options;
  const ownerId = options.ownerId ?? `${hostname()}#${process.pid}`;
  const root = resolve(options.stateDir, 'reconciliation');
  const pendingDir = resolve(root, 'pending');
  const resolutionsDir = resolve(root, 'resolutions');
  const byMissionDir = resolve(root, 'by-mission');
  ensureDirectory(pendingDir);
  ensureDirectory(resolutionsDir);
  ensureDirectory(byMissionDir);

  /** Defense in depth: every segment is already a SHA-256 digest. */
  function containedPath(base: string, ...segments: string[]): string {
    const candidate = resolve(base, ...segments);
    if (!candidate.startsWith(base + sep)) {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_PATH_ESCAPE',
        'Resolved durable reconciliation path escapes the configured state directory.'
      );
    }
    return candidate;
  }

  function requireIdentity(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_INVALID_IDENTITY',
        `${field} must be a non-empty string of at most 512 characters.`
      );
    }
    return value;
  }

  const pendingPathFor = (missionId: string): string =>
    containedPath(pendingDir, `${hashFor('runtime-reconciliation-mission-v1', missionId)}.json`);
  const resolutionPathFor = (resolutionId: string): string =>
    containedPath(resolutionsDir, `${hashFor('runtime-reconciliation-resolution-v1', resolutionId)}.json`);
  const missionIndexDirFor = (missionId: string): string =>
    containedPath(byMissionDir, hashFor('runtime-reconciliation-mission-v1', missionId));

  function publishSigned(directory: string, targetPath: string, signed: Record<string, unknown>): 'published' | 'exists' {
    const serialized = JSON.stringify({ ...signed, digest: digestOf(signed) });
    if (Buffer.byteLength(serialized, 'utf8') > maxRecordBytes) {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_RECORD_TOO_LARGE_TO_WRITE',
        `Reconciliation record exceeds the ${maxRecordBytes} byte bound; raise maxRecordBytes to persist it.`
      );
    }
    const stagedPath = stageFile(directory, serialized);
    try {
      return publishExclusive(stagedPath, targetPath);
    } finally {
      removeQuietly(stagedPath);
    }
  }

  function readPending(missionId: string): PendingIntentFile | undefined {
    const raw = readStateFile(pendingPathFor(missionId), maxRecordBytes);
    if (raw === undefined) return undefined;
    const signed = parseSigned(raw);
    if (signed.recordKind !== 'reconciliation-intent' || typeof signed.resolutionId !== 'string') {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_RECORD_MALFORMED',
        'Durable reconciliation state is not a well-formed decision intent.'
      );
    }
    return signed as unknown as PendingIntentFile;
  }

  function toResolutionRecord(signed: Record<string, unknown>): RuntimeReconciliationRecord {
    if (signed.recordKind !== 'reconciliation-resolution' || typeof signed.resolutionId !== 'string') {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_RECORD_MALFORMED',
        'Durable reconciliation state is not a well-formed resolution record.'
      );
    }
    const { recordKind: _recordKind, envelopeDigest: _envelopeDigest, ...record } = signed;
    return record as unknown as RuntimeReconciliationRecord;
  }

  function readResolution(resolutionId: string): RuntimeReconciliationRecord | undefined {
    const raw = readStateFile(resolutionPathFor(resolutionId), maxRecordBytes);
    return raw === undefined ? undefined : toResolutionRecord(parseSigned(raw));
  }

  function listResolutionsFor(missionId: string): RuntimeReconciliationRecord[] {
    const dir = missionIndexDirFor(missionId);
    const records: RuntimeReconciliationRecord[] = [];
    for (const name of listDirectory(dir).filter((entry) => entry.endsWith('.json')).sort()) {
      const raw = readStateFile(containedPath(dir, name), maxRecordBytes);
      if (raw === undefined) continue;
      records.push(toResolutionRecord(parseSigned(raw)));
    }
    return records.sort((left, right) => (
      left.appliedAt < right.appliedAt ? -1 : left.appliedAt > right.appliedAt ? 1 : 0
    ));
  }

  function readResolutionEnvelopeDigest(resolutionId: string): string | undefined {
    const raw = readStateFile(resolutionPathFor(resolutionId), maxRecordBytes);
    if (raw === undefined) return undefined;
    const signed = parseSigned(raw);
    return typeof signed.envelopeDigest === 'string' ? signed.envelopeDigest : undefined;
  }

  // -- Candidate reads ------------------------------------------------------

  function buildCandidate(missionId: string): RuntimeReconciliationCandidate | undefined {
    if (!store.inspectDurableState) {
      throw new RuntimeMissionReconciliationError(
        'RUNTIME_RECONCILIATION_STATE_DIR_INVALID',
        'The configured idempotency store does not expose the reconciliation seam.'
      );
    }
    const state = store.inspectDurableState(missionId);
    const runs = ledger.listRunsByMission(missionId);
    const pending = readPending(missionId);
    return classifyReconciliationCandidate({
      state,
      runs,
      pendingResolutionId: pending?.resolutionId ?? null,
    });
  }

  // -- Ledger projection ----------------------------------------------------

  function ledgerPlanFor(
    kind: RuntimeReconciliationDecision['kind'],
    category: RuntimeReconciliationCandidate['category']
  ): RuntimeMissionRunEventType[] {
    if (kind === 'confirm_completed') {
      return ['reconciliation_started', 'reconciliation_completed', 'completed'];
    }
    if (kind === 'confirm_not_executed') {
      return ['reconciliation_started', 'reconciliation_released', 'failed_known'];
    }
    return category === 'completed_result_ledger_incomplete'
      ? ['projection_repaired', 'completed']
      : ['projection_repaired', 'refused'];
  }

  /**
   * Appends only the transitions this resolution has not already recorded, so a
   * re-run after a crash extends the history instead of duplicating it.
   */
  function appendLedgerProjection(
    runId: string,
    plan: RuntimeMissionRunEventType[],
    ref: RuntimeMissionRunReconciliationRef,
    result: RuntimeMissionResult | null,
    detailMessage: string
  ): string[] {
    const run = ledger.getRun(runId);
    if (!run) return [`The agent run ledger no longer holds run ${runId}, so no projection was appended.`];
    const alreadyRecorded = run.events.filter(
      (event) => event.reconciliation?.resolutionId === ref.resolutionId
    ).length;
    const remaining = plan.slice(alreadyRecorded);
    if (remaining.length === 0) return [];

    const handle = ledger.appendToRun(runId);
    for (const type of remaining) {
      handle.record({
        type,
        reconciliation: ref,
        detail: { code: ref.reasonCode, message: detailMessage },
        ...(type === 'completed' && result
          ? {
            result: {
              status: result.status,
              completedAt: result.completedAt,
              durationMs: result.durationMs,
            },
          }
          : {}),
      });
    }
    return [];
  }

  // -- Apply ----------------------------------------------------------------

  interface ApplyOutcome {
    kind: 'applied' | 'conflict';
    code: RuntimeReconciliationErrorCode | null;
    message: string | null;
    warnings: string[];
    beforeFingerprint: string;
    afterFingerprint: string;
    resultDigest: string | null;
  }

  /**
   * The only place durable authority changes. Idempotent by construction and
   * guarded by compare-and-set on the exact observed claim id, so it is safe to
   * re-run after a crash and safe to run concurrently with nothing at all.
   */
  function applyIntent(intent: PendingIntentFile): ApplyOutcome {
    const inspect = (): RuntimeMissionDurableStateView => store.inspectDurableState!(intent.missionId);
    const before = inspect();
    const beforeFingerprint = fingerprintState(before);
    const warnings: string[] = [];
    const conflict = (code: RuntimeReconciliationErrorCode, message: string): ApplyOutcome => ({
      kind: 'conflict',
      code,
      message,
      warnings,
      beforeFingerprint,
      afterFingerprint: fingerprintState(inspect()),
      resultDigest: intent.resultDigest,
    });

    if (intent.decision.kind === 'confirm_completed') {
      const result = intent.decision.result ? redactResult(intent.decision.result) : null;
      if (!result || !intent.resultDigest) {
        return conflict(
          'RUNTIME_RECONCILIATION_RESULT_REQUIRED',
          'The decision carries no authoritative result to commit.'
        );
      }
      if (before.completed) {
        if (createReconciliationResultDigest(before.completed.result) !== intent.resultDigest) {
          return conflict(
            'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
            'A different authoritative result is already committed for this mission.'
          );
        }
        // Already committed by an earlier attempt of this same resolution.
      } else {
        // The binding is read back from durable state rather than carried in the
        // intent, so the raw idempotency key never reaches a reconciliation file.
        const binding = before.claim?.binding ?? null;
        if (!binding) {
          return conflict(
            'RUNTIME_RECONCILIATION_CLAIM_CAS_FAILED',
            'The observed claim is gone, so its replay binding can no longer be recovered.'
          );
        }
        if (!store.persistReconciledResult) {
          return conflict(
            'RUNTIME_RECONCILIATION_STORE_UNSUPPORTED',
            'The configured store cannot persist a reconciled result.'
          );
        }
        const commit = store.persistReconciledResult({ binding, result });
        if (commit.kind === 'already_present') {
          // Someone committed a result between our read and our publish. It is
          // authoritative; ours only stands if it is byte-identical.
          const now = inspect();
          if (
            !now.completed
            || createReconciliationResultDigest(now.completed.result) !== intent.resultDigest
          ) {
            return conflict(
              'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
              'A different authoritative result was committed for this mission concurrently.'
            );
          }
        }
      }
      if (before.claim) {
        if (!store.retireClaim) {
          return conflict(
            'RUNTIME_RECONCILIATION_STORE_UNSUPPORTED',
            'The configured store cannot retire a claim by compare-and-set.'
          );
        }
        const cas = store.retireClaim({
          missionId: intent.missionId,
          claimId: before.claim.claimId,
          state: 'unresolved',
        });
        if (cas.kind === 'conflict') {
          warnings.push(
            'The authoritative result is durably committed, but the observed claim could not be retired; '
            + 'the mission is fail-closed and will not be retried automatically.'
          );
          return conflict('RUNTIME_RECONCILIATION_CLAIM_CAS_FAILED', cas.reason);
        }
      }
    } else if (intent.decision.kind === 'confirm_not_executed') {
      if (before.completed) {
        return conflict(
          'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
          'A durable result exists for this mission, so it cannot be confirmed as never executed.'
        );
      }
      if (intent.claimId) {
        if (!store.retireClaim) {
          return conflict(
            'RUNTIME_RECONCILIATION_STORE_UNSUPPORTED',
            'The configured store cannot retire a claim by compare-and-set.'
          );
        }
        const cas = store.retireClaim({
          missionId: intent.missionId,
          claimId: intent.claimId,
          state: 'unresolved',
        });
        // `already_absent` is an earlier attempt of this same resolution.
        if (cas.kind === 'conflict') {
          return conflict('RUNTIME_RECONCILIATION_CLAIM_CAS_FAILED', cas.reason);
        }
      }
    } else if (before.claim || (intent.category === 'completed_result_ledger_incomplete' && !before.completed)) {
      // Projection repair may only run while the state it repairs still proves
      // the answer. Anything else is no longer a deterministic repair.
      return conflict(
        'RUNTIME_RECONCILIATION_STALE_OBSERVATION',
        'The durable state this projection repair was based on has changed.'
      );
    }

    return {
      kind: 'applied',
      code: null,
      message: null,
      warnings,
      beforeFingerprint,
      afterFingerprint: fingerprintState(inspect()),
      resultDigest: intent.resultDigest,
    };
  }

  // -- Resolution completion ------------------------------------------------

  /**
   * Runs an intent through apply, evidence and projection, then releases the
   * lock. Used both for a fresh decision and to forward-complete one a crashed
   * or slower process left pending.
   */
  function completeIntent(intent: PendingIntentFile, originator: boolean): RuntimeReconciliationOutcome {
    let record = readResolution(intent.resolutionId);
    let outcome: ApplyOutcome | null = null;

    if (!record) {
      options.failureInjector?.('after_decision_intent_before_mutation', intent.resolutionId);
      outcome = applyIntent(intent);
      options.failureInjector?.('after_mutation_before_applied_record', intent.resolutionId);

      const appliedAt = new Date().toISOString();
      const signed = {
        schemaVersion: RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION,
        recordKind: 'reconciliation-resolution' as const,
        envelopeDigest: intent.envelopeDigest,
        resolutionId: intent.resolutionId,
        missionId: intent.missionId,
        kind: intent.decision.kind,
        outcome: outcome.kind === 'applied' ? 'applied' : 'conflict',
        actor: {
          id: boundedText(intent.decision.actor.id),
          ...(intent.decision.actor.kind ? { kind: intent.decision.actor.kind } : {}),
        },
        authorityRef: boundedText(intent.decision.authorityRef),
        reasonCode: boundedText(intent.decision.reasonCode),
        rationale: boundedText(intent.decision.rationale),
        evidence: boundEvidence(intent.decision.evidence),
        decidedAt: intent.decision.decidedAt ?? intent.acquiredAt,
        appliedAt,
        observationToken: intent.decision.observationToken,
        beforeFingerprint: outcome.beforeFingerprint,
        afterFingerprint: outcome.afterFingerprint,
        executionRunId: intent.executionRunId,
        claimId: intent.claimId,
        resultDigest: outcome.resultDigest,
        warnings: outcome.warnings.map(boundedText),
        appliedBy: ownerId,
      };
      const published = publishSigned(resolutionsDir, resolutionPathFor(intent.resolutionId), signed);
      if (published === 'published') {
        // Index by mission with a hard link, so the record and its index entry
        // can never disagree and the index needs no schema of its own.
        const missionDir = missionIndexDirFor(intent.missionId);
        ensureDirectory(missionDir);
        publishExclusive(
          resolutionPathFor(intent.resolutionId),
          containedPath(missionDir, `${hashFor('runtime-reconciliation-resolution-v1', intent.resolutionId)}.json`)
        );
      }
      record = readResolution(intent.resolutionId)!;
    }

    const warnings = [...record.warnings];
    options.failureInjector?.('after_applied_record_before_ledger', intent.resolutionId);

    if (record.outcome === 'applied' && intent.executionRunId) {
      // Canonical claim/result state is already authoritative. A projection
      // failure here is reported, never retried and never re-mutated.
      try {
        warnings.push(...appendLedgerProjection(
          intent.executionRunId,
          ledgerPlanFor(intent.decision.kind, intent.category),
          {
            resolutionId: intent.resolutionId,
            decision: intent.decision.kind,
            actorId: record.actor.id,
            reasonCode: record.reasonCode,
          },
          intent.decision.result ? redactResult(intent.decision.result) : null,
          `Reconciled by ${record.actor.id} under ${record.authorityRef}.`
        ));
      } catch (error) {
        warnings.push(
          `The agent run ledger projection could not be appended (${
            error instanceof Error ? error.message : String(error)
          }); canonical claim and result state remain authoritative.`
        );
      }
    }

    removeQuietly(pendingPathFor(intent.missionId));

    // Only the submission that took reconciliation authority reports `applied`.
    // A forward-completion or an idempotent resubmission converges on `no_op`,
    // so "exactly one decision applied" is observable and not merely true
    // underneath — even when a peer finished the work on this call's behalf.
    const kind: RuntimeReconciliationOutcomeKind = record.outcome === 'applied'
      ? (originator ? 'applied' : 'no_op')
      : 'conflict';
    return {
      kind,
      resolutionId: intent.resolutionId,
      missionId: intent.missionId,
      code: outcome?.code ?? (record.outcome === 'applied' ? null : 'RUNTIME_RECONCILIATION_DECISION_CONFLICT'),
      message: outcome?.message ?? null,
      warnings,
      record,
    };
  }

  // -- Public surface -------------------------------------------------------

  /**
   * The already-settled truth for this exact decision, if one exists. Used
   * wherever a race could otherwise report a conflict for a decision that in
   * fact applied — possibly in another process running the same resolution.
   */
  function settledOutcome(
    decision: RuntimeReconciliationDecision,
    envelopeDigest: string,
    /** True when this call took reconciliation authority for the decision. */
    asOriginator: boolean
  ): RuntimeReconciliationOutcome | null {
    if (readResolutionEnvelopeDigest(decision.resolutionId) !== envelopeDigest) return null;
    const record = readResolution(decision.resolutionId)!;
    return {
      kind: record.outcome === 'applied' ? (asOriginator ? 'applied' : 'no_op') : 'conflict',
      resolutionId: decision.resolutionId,
      missionId: decision.missionId,
      code: record.outcome === 'applied' ? null : 'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
      message: null,
      warnings: record.warnings,
      record,
    };
  }

  function fail(
    decision: RuntimeReconciliationDecision,
    kind: RuntimeReconciliationOutcomeKind,
    code: RuntimeReconciliationErrorCode,
    message: string
  ): RuntimeReconciliationOutcome {
    return {
      kind,
      resolutionId: decision.resolutionId,
      missionId: decision.missionId,
      code,
      message,
      warnings: [],
      record: null,
    };
  }

  return {
    listCandidates(listOptions): RuntimeReconciliationCandidate[] {
      const requested = listOptions?.limit ?? RUNTIME_RECONCILIATION_DEFAULT_LIMIT;
      const limit = Math.max(0, Math.min(requested, RUNTIME_RECONCILIATION_MAX_LIMIT));
      const candidates: RuntimeReconciliationCandidate[] = [];
      // Deterministic: mission ids arrive sorted and are evaluated in order, so
      // the same durable state always yields the same bounded page.
      for (const missionId of ledger.listMissionIds()) {
        if (candidates.length >= limit) break;
        const candidate = buildCandidate(missionId);
        if (candidate) candidates.push(candidate);
      }
      return candidates;
    },

    inspectMission(missionId): RuntimeReconciliationCandidate | undefined {
      return buildCandidate(requireIdentity(missionId, 'missionId'));
    },

    getResolution(resolutionId): RuntimeReconciliationRecord | undefined {
      return readResolution(requireIdentity(resolutionId, 'resolutionId'));
    },

    listResolutionsByMission(missionId): RuntimeReconciliationRecord[] {
      return listResolutionsFor(requireIdentity(missionId, 'missionId'));
    },

    resolve(decision): RuntimeReconciliationOutcome {
      // 1. Nothing privileged happens on an unacceptable envelope.
      const issues = validateReconciliationDecision(decision);
      if (issues.length > 0) {
        return fail(
          decision,
          'invalid',
          'RUNTIME_RECONCILIATION_INVALID_DECISION',
          issues.map((issue) => `${issue.field}: ${issue.message}`).join('; ')
        );
      }
      if (!store.inspectDurableState || !store.retireClaim || !store.persistReconciledResult) {
        return fail(
          decision,
          'invalid',
          'RUNTIME_RECONCILIATION_STORE_UNSUPPORTED',
          'The configured idempotency store does not expose the reconciliation seam.'
        );
      }

      const envelopeDigest = createReconciliationEnvelopeDigest(decision);
      try {
        // 2. A stranded intent is finished first, whoever left it behind. This
        // runs before the applied-record shortcut on purpose: a process killed
        // between publishing its record and appending its projection leaves
        // both an applied record *and* a pending lock, and only completing the
        // intent releases the lock and finishes the projection.
        const pending = readPending(decision.missionId);
        if (pending) {
          if (pending.resolutionId === decision.resolutionId) {
            if (pending.envelopeDigest !== envelopeDigest) {
              return fail(
                decision,
                'conflict',
                'RUNTIME_RECONCILIATION_RESOLUTION_ID_REUSED',
                'A pending intent with this resolution id carries a different decision.'
              );
            }
            return completeIntent(pending, false);
          }
          completeIntent(pending, false);
        }

        // 3. An applied record for this identity is authoritative and idempotent.
        const existingDigest = readResolutionEnvelopeDigest(decision.resolutionId);
        if (existingDigest !== undefined) {
          if (existingDigest !== envelopeDigest) {
            return fail(
              decision,
              'conflict',
              'RUNTIME_RECONCILIATION_RESOLUTION_ID_REUSED',
              'This resolution id is already bound to a different decision.'
            );
          }
          const record = readResolution(decision.resolutionId)!;
          return {
            kind: record.outcome === 'applied' ? 'no_op' : 'conflict',
            resolutionId: decision.resolutionId,
            missionId: decision.missionId,
            code: record.outcome === 'applied' ? null : 'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
            message: null,
            warnings: record.warnings,
            record,
          };
        }

        // 4. Classify, then take exclusive reconciliation authority.
        const candidate = buildCandidate(decision.missionId);
        if (!candidate) {
          // A mission that was never ambiguous has nothing to reconcile; one
          // that already carries a resolution was resolved out from under this
          // decision, which is staleness, not an unknown mission.
          return listResolutionsFor(decision.missionId).length > 0
            ? fail(
              decision,
              'conflict',
              'RUNTIME_RECONCILIATION_STALE_OBSERVATION',
              'This mission was already reconciled; the observed state no longer exists.'
            )
            : fail(
              decision,
              'conflict',
              'RUNTIME_RECONCILIATION_UNKNOWN_MISSION',
              'This mission has no reconciliation candidate; there is nothing ambiguous to resolve.'
            );
        }
        if (candidate.observationToken !== decision.observationToken) {
          return fail(
            decision,
            'conflict',
            'RUNTIME_RECONCILIATION_STALE_OBSERVATION',
            'The observed state this decision was made about has changed.'
          );
        }
        if (!candidate.supportedDecisions.includes(decision.kind)) {
          return candidate.category === 'active_execution'
            ? fail(
              decision,
              'conflict',
              'RUNTIME_RECONCILIATION_ACTIVE_CLAIM_UNSUPPORTED',
              'The durable claim is active. P0 has no owner-liveness proof, so releasing it could permit a '
              + 'duplicate side effect; resolve it only after the owner has recorded an outcome.'
            )
            : fail(
              decision,
              'conflict',
              'RUNTIME_RECONCILIATION_UNSUPPORTED_DECISION',
              `Decision "${decision.kind}" is not supported for a "${candidate.category}" candidate.`
            );
        }

        const state = store.inspectDurableState(decision.missionId);
        const intent: PendingIntentFile = {
          schemaVersion: RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION,
          recordKind: 'reconciliation-intent',
          resolutionId: decision.resolutionId,
          missionId: decision.missionId,
          decision,
          envelopeDigest,
          claimId: candidate.claim?.claimId ?? null,
          executionRunId: candidate.executionRunId,
          resultDigest: decision.result ? createReconciliationResultDigest(redactResult(decision.result)) : null,
          category: candidate.category,
          beforeFingerprint: fingerprintState(state),
          ownerId,
          acquiredAt: new Date().toISOString(),
        };
        const { schemaVersion: _schemaVersion, ...intentBody } = intent;
        const acquired = publishSigned(
          pendingDir,
          pendingPathFor(decision.missionId),
          { schemaVersion: RUNTIME_MISSION_RECONCILIATION_SCHEMA_VERSION, ...intentBody }
        );
        if (acquired === 'exists') {
          // Another reconciler took authority between classify and publish.
          const raced = readPending(decision.missionId);
          if (raced) {
            // Our own decision, submitted twice concurrently: converge on it.
            if (raced.resolutionId === decision.resolutionId && raced.envelopeDigest === envelopeDigest) {
              return completeIntent(raced, false);
            }
            completeIntent(raced, false);
          }
          return settledOutcome(decision, envelopeDigest, false) ?? fail(
            decision,
            'conflict',
            'RUNTIME_RECONCILIATION_DECISION_CONFLICT',
            'Another reconciliation acquired authority for this mission first.'
          );
        }

        // 5. Re-verify under the lock. This is what stops two conflicting
        // decisions from both passing their pre-lock checks and both applying.
        const confirmed = buildCandidate(decision.missionId);
        if (!confirmed || confirmed.observationToken !== decision.observationToken) {
          removeQuietly(pendingPathFor(decision.missionId));
          // A peer may have forward-completed this very decision on our behalf
          // while we held authority; that still counts as our submission.
          return settledOutcome(decision, envelopeDigest, true) ?? fail(
            decision,
            'conflict',
            'RUNTIME_RECONCILIATION_STALE_OBSERVATION',
            'The observed state this decision was made about changed before authority was taken.'
          );
        }

        return completeIntent(intent, true);
      } catch (error) {
        if (error instanceof RuntimeMissionReconciliationError) {
          return fail(decision, 'corrupted_state', 'RUNTIME_RECONCILIATION_STATE_CORRUPTED', `${error.code}: ${error.message}`);
        }
        return fail(
          decision,
          'corrupted_state',
          'RUNTIME_RECONCILIATION_STATE_CORRUPTED',
          error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        );
      }
    },
  };
}
