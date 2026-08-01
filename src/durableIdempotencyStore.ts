/**
 * CHANTER Agent Runtime — durable mission claim & replay store (P0).
 *
 * `createInMemoryIdempotencyStore` protects one process. This store protects
 * the same mission identity across *processes* and across *restarts*, using
 * only Node's filesystem primitives — no third-party dependency, no daemon,
 * no shell.
 *
 * Two guarantees, built on two atomic operating-system operations:
 *
 *  1. Exclusive execution authority — the claim is written to a temporary
 *     file in full, then published with `link`, which atomically either
 *     creates the claim path or fails with EEXIST. It never replaces an
 *     existing claim, so exactly one caller can observe success for a given
 *     mission identity, and a competing reader never sees a partly written
 *     claim. (Creating the file first and filling it in afterwards would
 *     expose exactly that window.)
 *
 *  2. Durable completion — the completed record is written to a temporary
 *     file, flushed with `fsync`, then `rename`d over its final path. A reader
 *     therefore sees either the previous state or the complete new state,
 *     never a half-written record.
 *
 * Exact claim retirement temporarily publishes a second hard-link pathname to
 * the same immutable claim inode. That alias is claim-internal CAS machinery,
 * not an independent lock or authority: it has no separate payload and can
 * never authorize execution. Claim publication checks it on both sides of the
 * exclusive link so pathname reuse cannot make an old owner delete a new
 * process's claim.
 *
 * Everything else here exists to make untrusted or damaged state fail closed:
 * schema version, integrity digest, size bound, symlink rejection, and a
 * record path derived from a hex digest so no caller-supplied byte ever
 * reaches the filesystem as a path segment.
 *
 * Trust boundary (stated honestly): the integrity digest is an unkeyed
 * SHA-256. It detects corruption, truncation, and accidental modification of
 * a record's replay binding. It is not a MAC and does not defend against an
 * attacker who can already write to the state directory — that boundary is
 * filesystem permissions, which is why files are created `0o600` and
 * directories `0o700` where the platform honors them.
 *
 * P0 scope: this module never automatically recovers an interrupted mission.
 * An unresolved or actively-claimed mission stays fail-closed until a future
 * reconciliation slice resolves it.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import type {
  RuntimeMissionClaimOutcome,
  RuntimeMissionClaimTicket,
  RuntimeMissionIdempotencyRecord,
  RuntimeMissionIdempotencyStore,
  RuntimeMissionReplayBinding,
} from './missions.js';
import {
  APPROVAL_AUTHORITY_STORE_CAPABILITY,
  ApprovalCheckpointAuthorityError,
  assertRuntimeApprovalObservationMatchesManifest,
  canonicalizeApprovalAuthorityJson,
  decodeRuntimeApprovalAuthorityEvidence,
  decodeRuntimeApprovalCheckpointManifest,
  decodeRuntimeApprovalObservation,
  type ApprovalAuthorityJsonValue,
  type RuntimeApprovalAuthorityEvidence,
  type RuntimeApprovalCheckpointManifest,
  type RuntimeApprovalCheckpointStore,
  type RuntimeApprovalImmutablePublishResult,
  type RuntimeApprovalObservation,
} from './approvalCheckpointAuthority.js';

/** Current write schema. Readers continue to verify and normalize legacy v1 records. */
export const RUNTIME_DURABLE_STORE_SCHEMA_VERSION = 'runtime-durable-mission-store-v2';
const RUNTIME_DURABLE_STORE_LEGACY_SCHEMA_VERSION = 'runtime-durable-mission-store-v1';

/**
 * A duplicate exact retirement can briefly observe the first caller's CAS
 * alias. The store API is synchronous, so a bounded Atomics wait lets the
 * other process finish without turning ordinary idempotent contention into a
 * durable conflict. A stranded alias still times out and remains fail-closed.
 */
const CLAIM_RETIREMENT_SETTLE_TIMEOUT_MS = 1_000;
const CLAIM_RETIREMENT_POLL_MS = 5;
const claimRetirementWaitCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/** Default upper bound for one record file. Oversized state fails closed. */
export const RUNTIME_DURABLE_DEFAULT_MAX_RECORD_BYTES = 1_048_576;

export type RuntimeDurableStateErrorCode =
  | 'RUNTIME_DURABLE_STATE_DIR_INVALID'
  | 'RUNTIME_DURABLE_STATE_DIR_UNAVAILABLE'
  | 'RUNTIME_DURABLE_STATE_PATH_ESCAPE'
  | 'RUNTIME_DURABLE_STATE_NOT_A_FILE'
  | 'RUNTIME_DURABLE_STATE_SYMLINK'
  | 'RUNTIME_DURABLE_RECORD_OVERSIZED'
  | 'RUNTIME_DURABLE_RECORD_UNREADABLE'
  | 'RUNTIME_DURABLE_RECORD_MALFORMED'
  | 'RUNTIME_DURABLE_RECORD_UNKNOWN_SCHEMA'
  | 'RUNTIME_DURABLE_RECORD_INTEGRITY_FAILED'
  | 'RUNTIME_DURABLE_RECORD_TOO_LARGE_TO_WRITE'
  | 'RUNTIME_DURABLE_WRITE_FAILED';

/** Typed, bounded state-directory failure. Never carries raw file contents. */
export class RuntimeDurableStateError extends Error {
  readonly code: RuntimeDurableStateErrorCode;

  constructor(code: RuntimeDurableStateErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeDurableStateError';
    this.code = code;
  }
}

export interface DurableIdempotencyStoreOptions {
  /**
   * Directory that owns durable mission state. The caller chooses it, so it
   * can live outside any target product repository.
   */
  stateDir: string;
  /** Rejects any record file larger than this on read and on write. */
  maxRecordBytes?: number;
  /** Recorded on claims to aid a future reconciliation slice. Never a credential. */
  ownerId?: string;
}

// ---------------------------------------------------------------------------
// Canonical serialization + integrity
// ---------------------------------------------------------------------------

/**
 * Key-order-independent JSON, mirroring the canonicalization used for the
 * mission payload hash. Binding comparison and the integrity digest both run
 * through this, so a future binding field is covered automatically.
 */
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

function normalizedBinding(binding: RuntimeMissionReplayBinding): RuntimeMissionReplayBinding {
  return { ...binding, approvalAuthorityBindingHash: binding.approvalAuthorityBindingHash ?? null };
}

function bindingsEqual(left: RuntimeMissionReplayBinding, right: RuntimeMissionReplayBinding): boolean {
  return canonicalJson(normalizedBinding(left)) === canonicalJson(normalizedBinding(right));
}

// ---------------------------------------------------------------------------
// On-disk shapes
// ---------------------------------------------------------------------------

interface CompletedRecordFile {
  schemaVersion: string;
  kind: 'completed';
  completedAt: string;
  binding: RuntimeMissionReplayBinding;
  result: RuntimeMissionIdempotencyRecord['result'];
  digest: string;
}

interface ClaimFile {
  schemaVersion: string;
  kind: 'claim';
  state: 'active' | 'unresolved';
  claimId: string;
  ownerId: string;
  acquiredAt: string;
  reason?: string;
  binding: RuntimeMissionReplayBinding;
  digest: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReplayBinding(value: unknown, allowLegacyMissingApprovalHash = false): value is RuntimeMissionReplayBinding {
  if (!isPlainObject(value)) return false;
  const allowed = new Set([
    'missionId', 'action', 'workspaceId', 'provider', 'accountId', 'idempotencyKey',
    'payloadHash', 'downstreamOperationType', 'approvalAuthorityBindingHash',
  ]);
  if (Object.keys(value).some((field) => !allowed.has(field))) return false;
  const required = ['missionId', 'action', 'idempotencyKey', 'payloadHash', 'downstreamOperationType'] as const;
  for (const field of required) {
    if (typeof value[field] !== 'string' || value[field].length === 0 || value[field].length > 512) return false;
  }
  if (!/^[0-9a-f]{64}$/.test(value.payloadHash as string)) return false;
  const nullable = ['workspaceId', 'provider', 'accountId'] as const;
  for (const field of nullable) {
    if (value[field] !== null && (typeof value[field] !== 'string' || value[field].length > 1_024)) return false;
  }
  if (!('approvalAuthorityBindingHash' in value)) return allowLegacyMissingApprovalHash;
  if (value.approvalAuthorityBindingHash !== null
    && (typeof value.approvalAuthorityBindingHash !== 'string'
      || !/^[0-9a-f]{64}$/.test(value.approvalAuthorityBindingHash))) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function errnoCode(error: unknown): string | undefined {
  return isPlainObject(error) && typeof error.code === 'string' ? error.code : undefined;
}

/**
 * Writes `contents` to a uniquely named temporary file in `directory` and
 * flushes it to disk. The returned path holds complete, durable bytes; it is
 * the caller's job to publish or discard it.
 */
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
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_WRITE_FAILED',
      `Unable to stage durable mission state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
  return tempPath;
}

/**
 * Publishes staged bytes to `targetPath`, replacing whatever is there. A
 * concurrent reader observes either the old file or the whole new one:
 * `rename` over an existing path is atomic on POSIX and maps to
 * `MoveFileEx(MOVEFILE_REPLACE_EXISTING)` on Windows. The temporary file is
 * always removed, so a failed write leaves no orphan behind.
 */
function writeFileAtomic(directory: string, targetPath: string, contents: string): void {
  const tempPath = stageFile(directory, contents);
  try {
    renameSync(tempPath, targetPath);
  } catch (error) {
    removeQuietly(tempPath);
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_WRITE_FAILED',
      `Unable to commit durable mission state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or owned by another process. Nothing durable depends on it.
  }
}

/**
 * Reads a state file, or returns undefined when it does not exist. Rejects
 * anything that is not a regular file — in particular a symlink or Windows
 * junction planted at the record path, which `lstat` reports without
 * following it.
 */
function readStateFile(path: string, maxBytes: number): string | undefined {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_UNREADABLE',
      `Unable to stat durable mission state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
  if (stats.isSymbolicLink()) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_STATE_SYMLINK',
      'Durable mission state path is a symbolic link or junction, which is never followed.'
    );
  }
  if (!stats.isFile()) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_STATE_NOT_A_FILE',
      'Durable mission state path is not a regular file.'
    );
  }
  if (stats.size > maxBytes) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_OVERSIZED',
      `Durable mission state is ${stats.size} bytes, above the ${maxBytes} byte bound.`
    );
  }
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_UNREADABLE',
      `Unable to read durable mission state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

function parseStateFile(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_MALFORMED',
      'Durable mission state is not valid JSON.'
    );
  }
  if (!isPlainObject(parsed)) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_MALFORMED',
      'Durable mission state is not a JSON object.'
    );
  }
  if (
    parsed.schemaVersion !== RUNTIME_DURABLE_STORE_SCHEMA_VERSION
    && parsed.schemaVersion !== RUNTIME_DURABLE_STORE_LEGACY_SCHEMA_VERSION
  ) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_UNKNOWN_SCHEMA',
      `Durable mission state declares an unsupported schema version; expected ${RUNTIME_DURABLE_STORE_SCHEMA_VERSION}.`
    );
  }
  return parsed;
}

function decodeReplayBinding(
  value: unknown,
  schemaVersion: unknown
): RuntimeMissionReplayBinding | undefined {
  const legacy = schemaVersion === RUNTIME_DURABLE_STORE_LEGACY_SCHEMA_VERSION;
  if (!isReplayBinding(value, legacy)) return undefined;
  return normalizedBinding(value);
}

/**
 * Recomputes the digest over every field except the digest itself. A record
 * whose replay binding or result was modified after the write no longer
 * matches and is rejected.
 */
function verifyDigest(parsed: Record<string, unknown>): void {
  const { digest, ...signed } = parsed;
  if (typeof digest !== 'string' || digest !== digestOf(signed)) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_INTEGRITY_FAILED',
      'Durable mission state failed its integrity digest.'
    );
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Record identity is a SHA-256 of the mission id, so the on-disk name is
 * always 64 hex characters. No caller-supplied byte becomes a path segment,
 * which makes traversal (`..`, absolute paths, drive letters, NTFS streams)
 * structurally impossible rather than filtered.
 */
function recordIdFor(missionId: string): string {
  return createHash('sha256')
    .update(`runtime-durable-mission-record-v1 ${missionId}`)
    .digest('hex');
}

/**
 * Creates a durable, cross-process mission idempotency store.
 *
 * Implements the full `RuntimeMissionIdempotencyStore` contract including the
 * optional claim seam, so passing it to `executeMission` upgrades that mission
 * from process-local to cross-process duplicate protection with no other
 * change at the call site.
 */
export function createDurableIdempotencyStore(
  options: DurableIdempotencyStoreOptions
): RuntimeMissionIdempotencyStore & RuntimeApprovalCheckpointStore {
  if (typeof options.stateDir !== 'string' || options.stateDir.trim().length === 0) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_STATE_DIR_INVALID',
      'stateDir must be a non-empty path.'
    );
  }
  const maxRecordBytes = options.maxRecordBytes ?? RUNTIME_DURABLE_DEFAULT_MAX_RECORD_BYTES;
  if (!Number.isInteger(maxRecordBytes) || maxRecordBytes <= 0) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_STATE_DIR_INVALID',
      'maxRecordBytes must be a positive integer.'
    );
  }
  const ownerId = options.ownerId ?? `${hostname()}#${process.pid}`;
  const stateRoot = resolve(options.stateDir);
  const missionsDir = resolve(stateRoot, 'missions');
  const approvalEvidenceDir = resolve(stateRoot, 'approval-evidence');
  try {
    mkdirSync(missionsDir, { recursive: true, mode: 0o700 });
    mkdirSync(approvalEvidenceDir, { recursive: true, mode: 0o700 });
    for (const directory of [stateRoot, missionsDir, approvalEvidenceDir]) {
      const stats = lstatSync(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_STATE_DIR_INVALID',
          'Durable approval authority directories must be real directories, not links or junctions.'
        );
      }
    }
  } catch (error) {
    if (error instanceof RuntimeDurableStateError) throw error;
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_STATE_DIR_UNAVAILABLE',
      `Unable to open the durable mission state directory (${errnoCode(error) ?? 'unknown error'}).`
    );
  }

  /** Defense in depth: the digest already guarantees this, so a miss is a bug. */
  function pathFor(
    missionId: string,
    suffix:
      | '.json'
      | '.claim'
      | '.claim-retirement'
      | '.approval-checkpoint'
      | '.approval-observation'
  ): string {
    const id = recordIdFor(missionId);
    const candidate = resolve(missionsDir, `${id}${suffix}`);
    if (!candidate.startsWith(missionsDir + sep)) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_STATE_PATH_ESCAPE',
        'Resolved durable mission state path escapes the configured state directory.'
      );
    }
    return candidate;
  }

  function approvalEvidencePathFor(evidenceHash: string): string {
    if (!/^[0-9a-f]{64}$/.test(evidenceHash)) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_MALFORMED',
        'Approval authority evidence identity must be lowercase SHA-256 hex.'
      );
    }
    const candidate = resolve(approvalEvidenceDir, `${evidenceHash}.json`);
    if (!candidate.startsWith(approvalEvidenceDir + sep)) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_STATE_PATH_ESCAPE',
        'Resolved approval evidence path escapes the configured state directory.'
      );
    }
    return candidate;
  }

  function readCompleted(missionId: string): CompletedRecordFile | undefined {
    const raw = readStateFile(pathFor(missionId, '.json'), maxRecordBytes);
    if (raw === undefined) return undefined;
    const parsed = parseStateFile(raw);
    verifyDigest(parsed);
    const binding = decodeReplayBinding(parsed.binding, parsed.schemaVersion);
    if (parsed.kind !== 'completed' || !binding || !isPlainObject(parsed.result)) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_MALFORMED',
        'Durable mission state is not a well-formed completed record.'
      );
    }
    return { ...(parsed as unknown as CompletedRecordFile), binding };
  }

  function readClaimAt(path: string): ClaimFile | undefined {
    const raw = readStateFile(path, maxRecordBytes);
    if (raw === undefined) return undefined;
    const parsed = parseStateFile(raw);
    verifyDigest(parsed);
    const binding = decodeReplayBinding(parsed.binding, parsed.schemaVersion);
    if (
      parsed.kind !== 'claim'
      || (parsed.state !== 'active' && parsed.state !== 'unresolved')
      || typeof parsed.claimId !== 'string'
      || !binding
    ) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_MALFORMED',
        'Durable mission state is not a well-formed claim.'
      );
    }
    return { ...(parsed as unknown as ClaimFile), binding };
  }

  function readPrimaryClaim(missionId: string): ClaimFile | undefined {
    return readClaimAt(pathFor(missionId, '.claim'));
  }

  function readRetirementClaim(missionId: string): ClaimFile | undefined {
    return readClaimAt(pathFor(missionId, '.claim-retirement'));
  }

  /**
   * Alias-only state is still the same live claim and remains fail-closed.
   * Two different inodes at the primary and transition paths are never
   * silently collapsed into one apparent authority.
   */
  function readClaim(missionId: string): ClaimFile | undefined {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const primary = readPrimaryClaim(missionId);
      const retirement = readRetirementClaim(missionId);
      if (!primary || !retirement) return retirement ?? primary;
      try {
        const primaryStat = lstatSync(pathFor(missionId, '.claim'), { bigint: true });
        const retirementStat = lstatSync(pathFor(missionId, '.claim-retirement'), { bigint: true });
        if (primaryStat.dev === retirementStat.dev && primaryStat.ino === retirementStat.ino) {
          return retirement;
        }
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_RECORD_MALFORMED',
          'The durable claim primary and exact-mutation alias identify different claim inodes.'
        );
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') continue;
        throw error;
      }
    }
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_WRITE_FAILED',
      'Durable claim state changed repeatedly while it was being inspected.'
    );
  }

  function persistCompleted(record: RuntimeMissionIdempotencyRecord): void {
    const signed = {
      schemaVersion: RUNTIME_DURABLE_STORE_SCHEMA_VERSION,
      kind: 'completed' as const,
      completedAt: new Date().toISOString(),
      binding: record.binding,
      result: record.result,
    };
    const serialized = JSON.stringify({ ...signed, digest: digestOf(signed) });
    if (Buffer.byteLength(serialized, 'utf8') > maxRecordBytes) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_TOO_LARGE_TO_WRITE',
        `Completed mission record exceeds the ${maxRecordBytes} byte bound; raise maxRecordBytes to persist it.`
      );
    }
    writeFileAtomic(missionsDir, pathFor(record.binding.missionId, '.json'), serialized);
  }

  function serializeClaim(claim: Omit<ClaimFile, 'digest' | 'schemaVersion'>): string {
    const signed = { schemaVersion: RUNTIME_DURABLE_STORE_SCHEMA_VERSION, ...claim };
    return JSON.stringify({ ...signed, digest: digestOf(signed) });
  }

  type ExactClaimExpectation = {
    missionId: string;
    claimId: string;
    state: 'active' | 'unresolved';
  };
  type ExactClaimCasOutcome = ReturnType<NonNullable<RuntimeMissionIdempotencyStore['retireClaim']>>;
  type ExactClaimConflict = Extract<ExactClaimCasOutcome, { kind: 'conflict' }>;
  type ExactClaimPinOutcome =
    | {
      kind: 'pinned';
      claim: ClaimFile;
      claimPath: string;
      retirementPath: string;
    }
    | ExactClaimCasOutcome;

  /**
   * Removes an alias this process successfully published. Once published, the
   * alias remains fail-closed claim authority until its absence is proven;
   * only ENOENT is equivalent to successful cleanup.
   */
  function releaseOwnedExactClaimPin(retirementPath: string): ExactClaimConflict | undefined {
    try {
      unlinkSync(retirementPath);
      return undefined;
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') return undefined;
      return {
        kind: 'conflict',
        reason: `The owned exact claim mutation pin could not be removed (${code ?? 'unknown error'}).`,
      };
    }
  }

  /**
   * Serializes every exact claim mutation through one same-inode hard-link
   * alias. A caller that receives `pinned` owns that alias until it removes it.
   */
  function acquireExactClaimPin(expected: ExactClaimExpectation): ExactClaimPinOutcome {
    const claimPath = pathFor(expected.missionId, '.claim');
    const retirementPath = pathFor(expected.missionId, '.claim-retirement');
    const settleDeadline = performance.now() + CLAIM_RETIREMENT_SETTLE_TIMEOUT_MS;
    for (;;) {
      try {
        // The retirement path is a second hard link to the exact same immutable
        // claim inode. It excludes pathname reuse while this caller validates
        // and unlinks the primary path; it is not an independent authority.
        linkSync(claimPath, retirementPath);
        break;
      } catch (error) {
        const code = errnoCode(error);
        const retirementAliasExists = existsSync(retirementPath);
        if (code === 'ENOENT' && !retirementAliasExists) {
          return { kind: 'already_absent' };
        }
        if (code !== 'EEXIST' && !(code === 'ENOENT' && retirementAliasExists)) {
          return {
            kind: 'conflict',
            reason: `The exact claim mutation pin could not be published (${code ?? 'unknown error'}).`,
          };
        }

        // Multiple processes may forward-complete the same immutable
        // reconciliation intent. Only converge on an in-flight retirement of
        // the exact claim we were asked to retire; every other alias remains a
        // hard conflict.
        let inFlight: ClaimFile | undefined;
        try {
          inFlight = readRetirementClaim(expected.missionId);
        } catch (readError) {
          return {
            kind: 'conflict',
            reason: readError instanceof RuntimeDurableStateError
              ? `${readError.code}: ${readError.message}`
              : 'The existing exact claim retirement pin could not be read.',
          };
        }
        if (inFlight && (inFlight.claimId !== expected.claimId || inFlight.state !== expected.state)) {
          return { kind: 'conflict', reason: 'A different exact claim retirement is already in progress.' };
        }
        if (performance.now() >= settleDeadline) {
          return {
            kind: 'conflict',
            reason: 'Exact claim mutation did not settle within the bounded contention window.',
          };
        }
        Atomics.wait(claimRetirementWaitCell, 0, 0, CLAIM_RETIREMENT_POLL_MS);
      }
    }

    const releaseWith = (outcome: ExactClaimCasOutcome): ExactClaimCasOutcome => {
      return releaseOwnedExactClaimPin(retirementPath) ?? outcome;
    };
    let pinned: ClaimFile | undefined;
    try {
      pinned = readClaimAt(retirementPath);
    } catch (error) {
      return releaseWith({
        kind: 'conflict',
        reason: error instanceof RuntimeDurableStateError
          ? `${error.code}: ${error.message}`
          : 'The pinned durable claim could not be read.',
      });
    }
    if (!pinned || pinned.claimId !== expected.claimId) {
      return releaseWith({ kind: 'conflict', reason: 'The durable claim no longer has the observed claim id.' });
    }
    if (pinned.state !== expected.state) {
      return releaseWith({
        kind: 'conflict',
        reason: `The durable claim is now "${pinned.state}", not the observed "${expected.state}".`,
      });
    }

    let primary: ClaimFile | undefined;
    try {
      primary = readPrimaryClaim(expected.missionId);
    } catch (error) {
      return releaseWith({
        kind: 'conflict',
        reason: error instanceof RuntimeDurableStateError
          ? `${error.code}: ${error.message}`
          : 'The primary durable claim could not be read.',
      });
    }
    if (!primary) return releaseWith({ kind: 'already_absent' });
    if (primary.claimId !== pinned.claimId || primary.state !== pinned.state) {
      return releaseWith({ kind: 'conflict', reason: 'The primary claim changed during exact mutation.' });
    }
    try {
      const primaryStat = lstatSync(claimPath, { bigint: true });
      const retirementStat = lstatSync(retirementPath, { bigint: true });
      if (primaryStat.dev !== retirementStat.dev || primaryStat.ino !== retirementStat.ino) {
        return releaseWith({ kind: 'conflict', reason: 'The primary claim inode changed during exact mutation.' });
      }
    } catch (error) {
      return releaseWith(errnoCode(error) === 'ENOENT'
        ? { kind: 'already_absent' }
        : {
          kind: 'conflict',
          reason: `The exact durable claim could not be verified (${errnoCode(error) ?? 'unknown error'}).`,
        });
    }
    return { kind: 'pinned', claim: pinned, claimPath, retirementPath };
  }

  function retireExactClaim(
    expected: ExactClaimExpectation
  ): ReturnType<NonNullable<RuntimeMissionIdempotencyStore['retireClaim']>> {
    const pinned = acquireExactClaimPin(expected);
    if (pinned.kind !== 'pinned') return pinned;
    let outcome: ExactClaimCasOutcome;
    try {
      unlinkSync(pinned.claimPath);
      outcome = { kind: 'applied' };
    } catch (error) {
      outcome = errnoCode(error) === 'ENOENT'
        ? { kind: 'already_absent' }
        : {
          kind: 'conflict',
          reason: `The durable claim could not be retired (${errnoCode(error) ?? 'unknown error'}).`,
        };
    }
    return releaseOwnedExactClaimPin(pinned.retirementPath) ?? outcome;
  }

  function parseApprovalJson(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_MALFORMED',
        'Persisted approval authority state is not valid JSON.'
      );
    }
  }

  function readApprovalCheckpoint(missionId: string): RuntimeApprovalCheckpointManifest | undefined {
    const raw = readStateFile(pathFor(missionId, '.approval-checkpoint'), maxRecordBytes);
    return raw === undefined ? undefined : decodeRuntimeApprovalCheckpointManifest(parseApprovalJson(raw));
  }

  function readApprovalObservation(missionId: string): RuntimeApprovalObservation | undefined {
    const raw = readStateFile(pathFor(missionId, '.approval-observation'), maxRecordBytes);
    return raw === undefined ? undefined : decodeRuntimeApprovalObservation(parseApprovalJson(raw));
  }

  function readApprovalEvidence(evidenceHash: string): RuntimeApprovalAuthorityEvidence | undefined {
    const raw = readStateFile(approvalEvidencePathFor(evidenceHash), maxRecordBytes);
    return raw === undefined ? undefined : decodeRuntimeApprovalAuthorityEvidence(parseApprovalJson(raw));
  }

  function publishApprovalRecord<T>(input: {
    directory: string;
    targetPath: string;
    value: T;
    readExisting: () => T | undefined;
  }): RuntimeApprovalImmutablePublishResult<T> {
    const serialized = canonicalizeApprovalAuthorityJson(
      input.value as unknown as ApprovalAuthorityJsonValue
    );
    if (Buffer.byteLength(serialized, 'utf8') > maxRecordBytes) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_TOO_LARGE_TO_WRITE',
        `Approval authority record exceeds the ${maxRecordBytes} byte bound.`
      );
    }
    const stagedPath = stageFile(input.directory, serialized);
    try {
      linkSync(stagedPath, input.targetPath);
      return { status: 'published', value: input.value };
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') {
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_WRITE_FAILED',
          `Unable to publish immutable approval authority state (${errnoCode(error) ?? 'unknown error'}).`
        );
      }
      const existing = input.readExisting();
      if (
        existing !== undefined
        && canonicalizeApprovalAuthorityJson(existing as unknown as ApprovalAuthorityJsonValue) === serialized
      ) {
        return { status: 'replayed', value: existing };
      }
      return { status: 'conflict', code: 'APPROVAL_IMMUTABLE_PUBLICATION_CONFLICT' };
    } finally {
      removeQuietly(stagedPath);
    }
  }

  return {
    approvalAuthorityCapability: APPROVAL_AUTHORITY_STORE_CAPABILITY,

    getApprovalCheckpointManifest(missionId) {
      return readApprovalCheckpoint(missionId);
    },

    persistApprovalCheckpointManifest(manifest) {
      const validated = decodeRuntimeApprovalCheckpointManifest(manifest);
      return publishApprovalRecord({
        directory: missionsDir,
        targetPath: pathFor(validated.missionId, '.approval-checkpoint'),
        value: validated,
        readExisting: () => readApprovalCheckpoint(validated.missionId),
      });
    },

    getApprovalObservation(missionId) {
      return readApprovalObservation(missionId);
    },

    persistApprovalObservation(observation) {
      const validated = decodeRuntimeApprovalObservation(observation);
      const manifest = readApprovalCheckpoint(validated.missionId);
      if (!manifest) {
        throw new ApprovalCheckpointAuthorityError(
          'APPROVAL_CHECKPOINT_MISSING',
          'An approval observation cannot be published without its immutable checkpoint.'
        );
      }
      assertRuntimeApprovalObservationMatchesManifest(manifest, validated);
      return publishApprovalRecord({
        directory: missionsDir,
        targetPath: pathFor(validated.missionId, '.approval-observation'),
        value: validated,
        readExisting: () => readApprovalObservation(validated.missionId),
      });
    },

    getApprovalAuthorityEvidence(evidenceHash) {
      return readApprovalEvidence(evidenceHash);
    },

    persistApprovalAuthorityEvidence(evidence) {
      const validated = decodeRuntimeApprovalAuthorityEvidence(evidence);
      return publishApprovalRecord({
        directory: approvalEvidenceDir,
        targetPath: approvalEvidencePathFor(validated.evidenceHash),
        value: validated,
        readExisting: () => readApprovalEvidence(validated.evidenceHash),
      });
    },

    getByMissionId(missionId) {
      const completed = readCompleted(missionId);
      return completed ? { binding: completed.binding, result: completed.result } : undefined;
    },

    set(record) {
      persistCompleted(record);
      // `set` has no claim ticket. The completed record is authoritative, but
      // this compatibility seam must never delete an unproven claim pathname.
    },

    claimExecution(binding): RuntimeMissionClaimOutcome {
      const claimPath = pathFor(binding.missionId, '.claim');

      const completedOutcome = (completed: CompletedRecordFile): RuntimeMissionClaimOutcome =>
        bindingsEqual(completed.binding, binding)
          ? { kind: 'already_completed', record: { binding: completed.binding, result: completed.result } }
          : { kind: 'binding_mismatch', binding: completed.binding };
      const heldOutcome = (held: ClaimFile): RuntimeMissionClaimOutcome => {
        if (!bindingsEqual(held.binding, binding)) {
          return { kind: 'binding_mismatch', binding: held.binding };
        }
        return held.state === 'unresolved'
          ? {
            kind: 'unresolved_outcome',
            reason: held.reason ?? 'A previous execution ended without a known outcome.',
          }
          : { kind: 'active_claim', heldSince: held.acquiredAt, ownerId: held.ownerId ?? null };
      };

      try {
        const completed = readCompleted(binding.missionId);
        if (completed) return completedOutcome(completed);
        const heldBeforeClaim = readClaim(binding.missionId);
        if (heldBeforeClaim) return heldOutcome(heldBeforeClaim);

        // The claim is staged in full *before* it is published, then published
        // with `link`, which is both atomic and exclusive: it fails with
        // EEXIST rather than replacing an existing claim. Creating the file
        // first and filling it in afterwards would be neither — a competing
        // process could open the empty file and read a truncated claim.
        const ticket: RuntimeMissionClaimTicket = {
          missionId: binding.missionId,
          claimId: randomUUID(),
          acquiredAt: new Date().toISOString(),
        };
        const stagedPath = stageFile(
          missionsDir,
          serializeClaim({
            kind: 'claim',
            state: 'active',
            claimId: ticket.claimId,
            ownerId,
            acquiredAt: ticket.acquiredAt,
            binding,
          })
        );
        try {
          linkSync(stagedPath, claimPath);

          // A retire may have pinned the old claim after our pre-check and
          // removed its primary pathname before our exclusive link. The
          // staged hard link still pins our own new inode while we withdraw
          // it, so this cleanup cannot target a different process's claim.
          const retirementAfterClaim = readRetirementClaim(binding.missionId);
          if (retirementAfterClaim) {
            const published = readPrimaryClaim(binding.missionId);
            if (!published || published.claimId !== ticket.claimId) {
              return {
                kind: 'corrupted_state',
                reason: 'The claim path changed while exact retirement was in progress.',
              };
            }
            const stagedStat = lstatSync(stagedPath, { bigint: true });
            const publishedStat = lstatSync(claimPath, { bigint: true });
            if (stagedStat.dev !== publishedStat.dev || stagedStat.ino !== publishedStat.ino) {
              return {
                kind: 'corrupted_state',
                reason: 'The published claim inode changed while exact retirement was in progress.',
              };
            }
            unlinkSync(claimPath);
            return heldOutcome(retirementAfterClaim);
          }
        } catch (error) {
          if (errnoCode(error) !== 'EEXIST') {
            throw new RuntimeDurableStateError(
              'RUNTIME_DURABLE_WRITE_FAILED',
              `Unable to publish a durable mission claim (${errnoCode(error) ?? 'unknown error'}). `
              + 'The state directory must support hard links within itself.'
            );
          }
          // Someone else published first. Their claim is complete on disk, so
          // it can be read and reported truthfully.
          const held = readClaim(binding.missionId);
          if (!held) {
            // The holder retired the claim between our failed link and this
            // read. Whatever they wrote is authoritative; re-resolve from it.
            const raced = readCompleted(binding.missionId);
            return raced
              ? completedOutcome(raced)
              : { kind: 'unresolved_outcome', reason: 'A concurrent claim disappeared without recording an outcome.' };
          }
          return heldOutcome(held);
        } finally {
          // The published claim is a second link to the same inode; the
          // staging name is no longer needed either way.
          removeQuietly(stagedPath);
        }

        // Close the window between our completed-record read and the exclusive
        // publish: another process may have finished in between.
        const completedAfterClaim = readCompleted(binding.missionId);
        if (completedAfterClaim) {
          retireExactClaim({ missionId: ticket.missionId, claimId: ticket.claimId, state: 'active' });
          return completedOutcome(completedAfterClaim);
        }
        return { kind: 'claimed', claim: ticket };
      } catch (error) {
        if (error instanceof RuntimeDurableStateError) {
          return { kind: 'corrupted_state', reason: `${error.code}: ${error.message}` };
        }
        throw error;
      }
    },

    completeExecution(claim, record) {
      // The adapter's side effect already happened. Recording it is always the
      // fail-closed move: a missing completed record would let a later process
      // execute the same mission a second time.
      persistCompleted(record);
      retireExactClaim({ missionId: claim.missionId, claimId: claim.claimId, state: 'active' });
    },

    releaseExecution(claim) {
      // Only for outcomes the adapter itself reported as having no side
      // effect, so a corrected retry can reuse the same mission identity.
      return retireExactClaim({ missionId: claim.missionId, claimId: claim.claimId, state: 'active' });
    },

    abandonExecution(claim, reason) {
      const pinned = acquireExactClaimPin({
        missionId: claim.missionId,
        claimId: claim.claimId,
        state: 'active',
      });
      if (pinned.kind !== 'pinned') {
        const conflictReason = pinned.kind === 'conflict'
          ? pinned.reason
          : 'The exact active claim is already absent.';
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_WRITE_FAILED',
          `Unable to preserve the mission as unresolved: ${conflictReason}`
        );
      }
      let transitionError: unknown;
      try {
        writeFileAtomic(
          missionsDir,
          pinned.claimPath,
          serializeClaim({
            kind: 'claim',
            state: 'unresolved',
            claimId: pinned.claim.claimId,
            ownerId: pinned.claim.ownerId,
            acquiredAt: pinned.claim.acquiredAt,
            reason,
            binding: pinned.claim.binding,
          })
        );
      } catch (error) {
        transitionError = error;
      }
      const cleanupFailure = releaseOwnedExactClaimPin(pinned.retirementPath);
      if (cleanupFailure) {
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_WRITE_FAILED',
          `Unable to preserve the mission as unresolved: ${cleanupFailure.reason}`
        );
      }
      if (transitionError !== undefined) throw transitionError;
    },

    // -- Reconciliation seam ------------------------------------------------

    inspectDurableState(missionId) {
      // Both reads throw on untrusted bytes, so a corrupted claim can never be
      // reported to a reconciler as "no claim".
      const completed = readCompleted(missionId);
      const claim = readClaim(missionId);
      return {
        missionId,
        completed: completed
          ? { completedAt: completed.completedAt, binding: completed.binding, result: completed.result }
          : null,
        claim: claim
          ? {
            claimId: claim.claimId,
            state: claim.state,
            ownerId: claim.ownerId ?? null,
            acquiredAt: claim.acquiredAt,
            reason: claim.reason ?? null,
            binding: claim.binding,
          }
          : null,
      };
    },

    persistReconciledResult(record) {
      // Deliberately does not remove the claim: retiring it is a separate
      // compare-and-set, so a result can be committed before authority moves.
      //
      // Publication is `link`, not `rename`: it never replaces an existing
      // completed record, so a reconciler cannot overwrite a result the owner
      // committed, and two reconcilers converging on the same mission cannot
      // race each other's writes (which on Windows surfaces as EPERM rather
      // than a silent last-writer-wins).
      const signed = {
        schemaVersion: RUNTIME_DURABLE_STORE_SCHEMA_VERSION,
        kind: 'completed' as const,
        completedAt: new Date().toISOString(),
        binding: record.binding,
        result: record.result,
      };
      const serialized = JSON.stringify({ ...signed, digest: digestOf(signed) });
      if (Buffer.byteLength(serialized, 'utf8') > maxRecordBytes) {
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_RECORD_TOO_LARGE_TO_WRITE',
          `Completed mission record exceeds the ${maxRecordBytes} byte bound; raise maxRecordBytes to persist it.`
        );
      }
      const stagedPath = stageFile(missionsDir, serialized);
      try {
        linkSync(stagedPath, pathFor(record.binding.missionId, '.json'));
        return { kind: 'committed' };
      } catch (error) {
        if (errnoCode(error) === 'EEXIST') return { kind: 'already_present' };
        throw new RuntimeDurableStateError(
          'RUNTIME_DURABLE_WRITE_FAILED',
          `Unable to publish a durable mission result (${errnoCode(error) ?? 'unknown error'}).`
        );
      } finally {
        removeQuietly(stagedPath);
      }
    },

    retireClaim(expected) {
      return retireExactClaim(expected);
    },
  };
}
