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
import type {
  RuntimeMissionClaimOutcome,
  RuntimeMissionClaimTicket,
  RuntimeMissionIdempotencyRecord,
  RuntimeMissionIdempotencyStore,
  RuntimeMissionReplayBinding,
} from './missions.js';

/** Bumped only when the on-disk layout changes. Unknown versions fail closed. */
export const RUNTIME_DURABLE_STORE_SCHEMA_VERSION = 'runtime-durable-mission-store-v1';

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

function bindingsEqual(left: RuntimeMissionReplayBinding, right: RuntimeMissionReplayBinding): boolean {
  return canonicalJson(left) === canonicalJson(right);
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

function isReplayBinding(value: unknown): value is RuntimeMissionReplayBinding {
  if (!isPlainObject(value)) return false;
  const required = ['missionId', 'action', 'idempotencyKey', 'payloadHash', 'downstreamOperationType'] as const;
  for (const field of required) {
    if (typeof value[field] !== 'string') return false;
  }
  const nullable = ['workspaceId', 'provider', 'accountId'] as const;
  for (const field of nullable) {
    if (value[field] !== null && typeof value[field] !== 'string') return false;
  }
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
  if (parsed.schemaVersion !== RUNTIME_DURABLE_STORE_SCHEMA_VERSION) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_RECORD_UNKNOWN_SCHEMA',
      `Durable mission state declares an unsupported schema version; expected ${RUNTIME_DURABLE_STORE_SCHEMA_VERSION}.`
    );
  }
  return parsed;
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
): RuntimeMissionIdempotencyStore {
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
  const missionsDir = resolve(options.stateDir, 'missions');
  try {
    mkdirSync(missionsDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new RuntimeDurableStateError(
      'RUNTIME_DURABLE_STATE_DIR_UNAVAILABLE',
      `Unable to open the durable mission state directory (${errnoCode(error) ?? 'unknown error'}).`
    );
  }

  /** Defense in depth: the digest already guarantees this, so a miss is a bug. */
  function pathFor(missionId: string, suffix: '.json' | '.claim'): string {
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

  function readCompleted(missionId: string): CompletedRecordFile | undefined {
    const raw = readStateFile(pathFor(missionId, '.json'), maxRecordBytes);
    if (raw === undefined) return undefined;
    const parsed = parseStateFile(raw);
    verifyDigest(parsed);
    if (parsed.kind !== 'completed' || !isReplayBinding(parsed.binding) || !isPlainObject(parsed.result)) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_MALFORMED',
        'Durable mission state is not a well-formed completed record.'
      );
    }
    return parsed as unknown as CompletedRecordFile;
  }

  function readClaim(missionId: string): ClaimFile | undefined {
    const raw = readStateFile(pathFor(missionId, '.claim'), maxRecordBytes);
    if (raw === undefined) return undefined;
    const parsed = parseStateFile(raw);
    verifyDigest(parsed);
    if (
      parsed.kind !== 'claim'
      || (parsed.state !== 'active' && parsed.state !== 'unresolved')
      || typeof parsed.claimId !== 'string'
      || !isReplayBinding(parsed.binding)
    ) {
      throw new RuntimeDurableStateError(
        'RUNTIME_DURABLE_RECORD_MALFORMED',
        'Durable mission state is not a well-formed claim.'
      );
    }
    return parsed as unknown as ClaimFile;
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

  /** Only the current owner may retire or rewrite a claim. */
  function ownsClaim(ticket: RuntimeMissionClaimTicket): ClaimFile | undefined {
    let existing: ClaimFile | undefined;
    try {
      existing = readClaim(ticket.missionId);
    } catch {
      // A claim we can no longer parse must not be rewritten or deleted; the
      // next claim attempt reports it as corrupted state and fails closed.
      return undefined;
    }
    return existing?.claimId === ticket.claimId ? existing : undefined;
  }

  return {
    getByMissionId(missionId) {
      const completed = readCompleted(missionId);
      return completed ? { binding: completed.binding, result: completed.result } : undefined;
    },

    set(record) {
      persistCompleted(record);
      // A completed record supersedes any claim for the same mission, so the
      // lock never outlives the execution it protected.
      removeQuietly(pathFor(record.binding.missionId, '.claim'));
    },

    claimExecution(binding): RuntimeMissionClaimOutcome {
      const claimPath = pathFor(binding.missionId, '.claim');

      const completedOutcome = (completed: CompletedRecordFile): RuntimeMissionClaimOutcome =>
        bindingsEqual(completed.binding, binding)
          ? { kind: 'already_completed', record: { binding: completed.binding, result: completed.result } }
          : { kind: 'binding_mismatch', binding: completed.binding };

      try {
        const completed = readCompleted(binding.missionId);
        if (completed) return completedOutcome(completed);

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
          if (!bindingsEqual(held.binding, binding)) {
            return { kind: 'binding_mismatch', binding: held.binding };
          }
          return held.state === 'unresolved'
            ? {
              kind: 'unresolved_outcome',
              reason: held.reason ?? 'A previous execution ended without a known outcome.',
            }
            : { kind: 'active_claim', heldSince: held.acquiredAt, ownerId: held.ownerId ?? null };
        } finally {
          // The published claim is a second link to the same inode; the
          // staging name is no longer needed either way.
          removeQuietly(stagedPath);
        }

        // Close the window between our completed-record read and the exclusive
        // publish: another process may have finished in between.
        const completedAfterClaim = readCompleted(binding.missionId);
        if (completedAfterClaim) {
          removeQuietly(claimPath);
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
      if (ownsClaim(claim)) removeQuietly(pathFor(claim.missionId, '.claim'));
    },

    releaseExecution(claim) {
      // Only for outcomes the adapter itself reported as having no side
      // effect, so a corrected retry can reuse the same mission identity.
      if (ownsClaim(claim)) removeQuietly(pathFor(claim.missionId, '.claim'));
    },

    abandonExecution(claim, reason) {
      const held = ownsClaim(claim);
      if (!held) return;
      writeFileAtomic(
        missionsDir,
        pathFor(claim.missionId, '.claim'),
        serializeClaim({
          kind: 'claim',
          state: 'unresolved',
          claimId: held.claimId,
          ownerId: held.ownerId,
          acquiredAt: held.acquiredAt,
          reason,
          binding: held.binding,
        })
      );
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
      const claimPath = pathFor(expected.missionId, '.claim');
      let held: ClaimFile | undefined;
      try {
        held = readClaim(expected.missionId);
      } catch (error) {
        // A claim we cannot parse is never removed. Deleting it would destroy
        // the only evidence that execution authority was ever taken. But a
        // concurrent retirement can also make the path briefly unreadable on
        // Windows, so "unreadable" only counts as a conflict while the claim
        // is actually still there.
        if (!existsSync(claimPath)) return { kind: 'already_absent' };
        return {
          kind: 'conflict',
          reason: error instanceof RuntimeDurableStateError
            ? `${error.code}: ${error.message}`
            : 'The durable claim could not be read.',
        };
      }
      if (!held) return { kind: 'already_absent' };
      if (held.claimId !== expected.claimId) {
        return { kind: 'conflict', reason: 'The durable claim no longer has the observed claim id.' };
      }
      if (held.state !== expected.state) {
        return {
          kind: 'conflict',
          reason: `The durable claim is now "${held.state}", not the observed "${expected.state}".`,
        };
      }
      // Reported honestly rather than swallowed: a caller told the claim was
      // retired must be able to rely on it. The desired state is "this claim is
      // gone", so a failure only counts if the claim survived it.
      try {
        unlinkSync(claimPath);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT' && existsSync(claimPath)) {
          return {
            kind: 'conflict',
            reason: `The durable claim could not be retired (${errnoCode(error) ?? 'unknown error'}).`,
          };
        }
      }
      return { kind: 'applied' };
    },
  };
}
