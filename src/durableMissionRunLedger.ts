/**
 * CHANTER Agent Runtime — durable Agent Run Ledger implementation (P0).
 *
 * One mission run is an append-only sequence of event files. Persistence uses
 * exactly one operating-system primitive, `link`, which is both atomic and
 * *exclusive*: it either creates the target path or fails with EEXIST, and it
 * never replaces an existing file.
 *
 *   1. the event is written to a uniquely named temporary file in full and
 *      flushed with `fsync`;
 *   2. it is then published with `link` under its sequence number.
 *
 * Two consequences follow directly, and they are the reason `rename` is not
 * used anywhere in this module:
 *
 *  - a reader never observes a partially written event (publication is a
 *    single directory operation on already-durable bytes);
 *  - a published event is never overwritten, so a conflicting write fails
 *    loudly as a sequence conflict instead of silently rewriting history.
 *    This is what makes "must not overwrite a conflicting run silently" a
 *    structural property rather than a convention.
 *
 * Concurrency. Runs are single-writer by construction: a run is created by one
 * `executeMission` call in one process and appended to only by that call.
 * Two processes racing the same mission produce two *different* runs (at most
 * one of which acquires the durable claim), never two writers on one run. The
 * exclusive publish is the backstop that turns any violation of that into a
 * typed error.
 *
 * Interruption. A process killed mid-adapter writes nothing further, so its
 * run simply stops at `adapter_started` and stays nonterminal in state
 * `executing`. Nothing is repaired, retried, or reinterpreted here: P0 leaves
 * unresolved and interrupted runs exactly as they were found.
 *
 * Trust boundary, stated honestly: the integrity digest is an unkeyed SHA-256.
 * It detects corruption, truncation and accidental modification. It is not a
 * MAC and does not defend against an attacker who can already write to the
 * state directory — that boundary is filesystem permissions, which is why
 * files are created `0o600` and directories `0o700` where the platform honors
 * them.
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

import { redactText } from './redaction.js';
import {
  checkMissionRunTransition,
  isTerminalMissionRunEvent,
  runStateForMissionRunEvent,
  type RuntimeMissionRun,
  type RuntimeMissionRunApprovalAuthorityRef,
  type RuntimeMissionRunBegin,
  type RuntimeMissionRunClaimRef,
  type RuntimeMissionRunEvent,
  type RuntimeMissionRunEventType,
  type RuntimeMissionRunHandle,
  type RuntimeMissionRunLedger,
  type RuntimeMissionRunScope,
  type RuntimeMissionRunTransition,
} from './missionRunLedger.js';

/** Bumped only when the on-disk layout changes. Unknown versions fail closed. */
export const RUNTIME_MISSION_RUN_LEDGER_SCHEMA_VERSION = 'runtime-mission-run-ledger-v1';

/** Default upper bound for one event file. Oversized state fails closed. */
export const RUNTIME_MISSION_RUN_LEDGER_DEFAULT_MAX_EVENT_BYTES = 65_536;

/** Upper bound on events in one run. A run past this bound fails closed. */
export const RUNTIME_MISSION_RUN_LEDGER_MAX_EVENTS = 256;

/** Bound applied to every persisted free-text and correlation string. */
const MAX_TEXT_LENGTH = 1_024;

/** Bound applied to identity inputs that become part of a derived path. */
const MAX_IDENTITY_LENGTH = 512;

const EVENT_FILE_PATTERN = /^\d{6}\.json$/;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_HEX_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type RuntimeMissionRunLedgerErrorCode =
  | 'RUNTIME_RUN_LEDGER_STATE_DIR_INVALID'
  | 'RUNTIME_RUN_LEDGER_STATE_DIR_UNAVAILABLE'
  | 'RUNTIME_RUN_LEDGER_PATH_ESCAPE'
  | 'RUNTIME_RUN_LEDGER_INVALID_IDENTITY'
  | 'RUNTIME_RUN_LEDGER_NOT_A_FILE'
  | 'RUNTIME_RUN_LEDGER_SYMLINK'
  | 'RUNTIME_RUN_LEDGER_RECORD_OVERSIZED'
  | 'RUNTIME_RUN_LEDGER_RECORD_UNREADABLE'
  | 'RUNTIME_RUN_LEDGER_RECORD_MALFORMED'
  | 'RUNTIME_RUN_LEDGER_RECORD_UNKNOWN_SCHEMA'
  | 'RUNTIME_RUN_LEDGER_RECORD_INTEGRITY_FAILED'
  | 'RUNTIME_RUN_LEDGER_RECORD_TOO_LARGE_TO_WRITE'
  | 'RUNTIME_RUN_LEDGER_WRITE_FAILED'
  | 'RUNTIME_RUN_LEDGER_SEQUENCE_CONFLICT'
  | 'RUNTIME_RUN_LEDGER_INVALID_TRANSITION'
  | 'RUNTIME_RUN_LEDGER_RUN_LIMIT_EXCEEDED'
  | 'RUNTIME_RUN_LEDGER_DUPLICATE_EXECUTION';

/** Typed, bounded run-ledger failure. Never carries raw file contents. */
export class RuntimeMissionRunLedgerError extends Error {
  readonly code: RuntimeMissionRunLedgerErrorCode;

  constructor(code: RuntimeMissionRunLedgerErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeMissionRunLedgerError';
    this.code = code;
  }
}

export interface DurableMissionRunLedgerOptions {
  /**
   * Directory that owns durable run state. It may be the same directory the
   * durable idempotency store uses: the two occupy disjoint subdirectories.
   */
  stateDir: string;
  /** Rejects any event file larger than this on read and on write. */
  maxEventBytes?: number;
  /** Recorded on every event to identify the writing process. Never a credential. */
  ownerId?: string;
}

// ---------------------------------------------------------------------------
// Canonical serialization + integrity
// ---------------------------------------------------------------------------

/** Key-order-independent JSON, mirroring the durable mission store's canonicalization. */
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

// ---------------------------------------------------------------------------
// Bounding + redaction
// ---------------------------------------------------------------------------

/**
 * Every persisted string passes through here. Redaction runs first so a secret
 * can never survive by being pushed past the truncation point, and truncation
 * runs second so an unbounded adapter message can never grow an event past its
 * size bound and fail the write — which, before the adapter runs, would fail
 * the whole mission closed.
 */
function boundedText(value: string): string {
  const redacted = redactText(value);
  return redacted.length <= MAX_TEXT_LENGTH
    ? redacted
    : `${redacted.slice(0, MAX_TEXT_LENGTH)}…[truncated]`;
}

function boundedNullableText(value: string | null): string | null {
  return value === null ? null : boundedText(value);
}

function requireIdentity(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_INVALID_IDENTITY',
      `${field} must be a non-empty string.`
    );
  }
  if (value.length > MAX_IDENTITY_LENGTH) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_INVALID_IDENTITY',
      `${field} exceeds the ${MAX_IDENTITY_LENGTH} character bound.`
    );
  }
  return value;
}

function boundScope(scope: RuntimeMissionRunScope): RuntimeMissionRunScope {
  return {
    product: scope.product,
    action: boundedText(scope.action),
    traceId: boundedText(scope.traceId),
    actorId: boundedText(scope.actorId),
    tenantUserId: boundedText(scope.tenantUserId),
    workspaceId: boundedNullableText(scope.workspaceId),
    accountId: boundedNullableText(scope.accountId),
    provider: boundedNullableText(scope.provider),
  };
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_INVALID_IDENTITY',
      `${field} must be a 64-character lowercase SHA-256 digest.`
    );
  }
  return value;
}

function requireCommitHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !COMMIT_HEX_PATTERN.test(value)) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_INVALID_IDENTITY',
      `${field} must be a full lowercase Git object id.`
    );
  }
  return value;
}

function boundClaimRef(claim: RuntimeMissionRunClaimRef | null): RuntimeMissionRunClaimRef | null {
  if (claim === null) return null;
  return {
    idempotencyKeyHash: requireSha256(claim.idempotencyKeyHash, 'claim.idempotencyKeyHash'),
    payloadHash: requireSha256(claim.payloadHash, 'claim.payloadHash'),
    downstreamOperationType: requireIdentity(
      claim.downstreamOperationType,
      'claim.downstreamOperationType'
    ),
    approvalAuthorityBindingHash: claim.approvalAuthorityBindingHash === null
      ? null
      : requireSha256(
        claim.approvalAuthorityBindingHash,
        'claim.approvalAuthorityBindingHash'
      ),
    claimId: claim.claimId === null ? null : requireIdentity(claim.claimId, 'claim.claimId'),
  };
}

function boundApprovalAuthorityRef(
  authority: RuntimeMissionRunApprovalAuthorityRef | null
): RuntimeMissionRunApprovalAuthorityRef | null {
  if (authority === null) return null;
  return {
    checkpointId: requireIdentity(authority.checkpointId, 'approvalAuthority.checkpointId'),
    approvalRequestId: requireIdentity(
      authority.approvalRequestId,
      'approvalAuthority.approvalRequestId'
    ),
    manifestHash: requireSha256(authority.manifestHash, 'approvalAuthority.manifestHash'),
    observationHash: authority.observationHash === null
      ? null
      : requireSha256(authority.observationHash, 'approvalAuthority.observationHash'),
    bindingHash: authority.bindingHash === null
      ? null
      : requireSha256(authority.bindingHash, 'approvalAuthority.bindingHash'),
    repositoryId: requireSha256(authority.repositoryId, 'approvalAuthority.repositoryId'),
    expectedHead: requireCommitHash(authority.expectedHead, 'approvalAuthority.expectedHead'),
    evidenceHash: requireSha256(authority.evidenceHash, 'approvalAuthority.evidenceHash'),
    refusalSignature: authority.refusalSignature === null
      ? null
      : requireSha256(authority.refusalSignature, 'approvalAuthority.refusalSignature'),
  };
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function errnoCode(error: unknown): string | undefined {
  return isPlainObject(error) && typeof error.code === 'string' ? error.code : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or owned by another process. Nothing durable depends on it.
  }
}

/**
 * Writes `contents` to a uniquely named temporary file and flushes it. The
 * returned path holds complete, durable bytes; publishing it is the caller's job.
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
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_WRITE_FAILED',
      `Unable to stage a durable run ledger event (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
  return tempPath;
}

/**
 * Publishes staged bytes at `targetPath` without ever replacing an existing
 * file. EEXIST is reported as a sequence conflict, never swallowed.
 */
function publishExclusive(stagedPath: string, targetPath: string, conflictMessage: string): void {
  try {
    linkSync(stagedPath, targetPath);
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') {
      throw new RuntimeMissionRunLedgerError('RUNTIME_RUN_LEDGER_SEQUENCE_CONFLICT', conflictMessage);
    }
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_WRITE_FAILED',
      `Unable to publish a durable run ledger event (${errnoCode(error) ?? 'unknown error'}). `
      + 'The state directory must support hard links within itself.'
    );
  }
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_STATE_DIR_UNAVAILABLE',
      `Unable to open a durable run ledger directory (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

/**
 * Reads a state file, or returns undefined when it does not exist. Rejects
 * anything that is not a regular file — in particular a symlink or Windows
 * junction planted at the path, which `lstat` reports without following it.
 */
function readStateFile(path: string, maxBytes: number): string | undefined {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_UNREADABLE',
      `Unable to stat durable run ledger state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
  if (stats.isSymbolicLink()) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_SYMLINK',
      'Durable run ledger path is a symbolic link or junction, which is never followed.'
    );
  }
  if (!stats.isFile()) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_NOT_A_FILE',
      'Durable run ledger path is not a regular file.'
    );
  }
  if (stats.size > maxBytes) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_OVERSIZED',
      `Durable run ledger event is ${stats.size} bytes, above the ${maxBytes} byte bound.`
    );
  }
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_UNREADABLE',
      `Unable to read durable run ledger state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

/** Lists a directory, or returns an empty list when it does not exist. */
function listDirectory(path: string): string[] {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) {
      throw new RuntimeMissionRunLedgerError(
        'RUNTIME_RUN_LEDGER_SYMLINK',
        'Durable run ledger directory is a symbolic link or junction, which is never followed.'
      );
    }
    if (!stats.isDirectory()) {
      throw new RuntimeMissionRunLedgerError(
        'RUNTIME_RUN_LEDGER_NOT_A_FILE',
        'Durable run ledger directory path is not a directory.'
      );
    }
    return readdirSync(path);
  } catch (error) {
    if (error instanceof RuntimeMissionRunLedgerError) throw error;
    if (errnoCode(error) === 'ENOENT') return [];
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_UNREADABLE',
      `Unable to list durable run ledger state (${errnoCode(error) ?? 'unknown error'}).`
    );
  }
}

// ---------------------------------------------------------------------------
// Event decoding
// ---------------------------------------------------------------------------

const EVENT_TYPES: ReadonlySet<string> = new Set<RuntimeMissionRunEventType>([
  'received', 'approval_pending', 'approval_resume_requested', 'refused', 'replayed',
  'claim_blocked', 'claim_acquired', 'approval_authority_accepted',
  'approval_authority_refused', 'adapter_started', 'adapter_returned', 'adapter_threw',
  'result_persisted', 'persistence_failed', 'completed', 'failed_known', 'unresolved',
  'reconciliation_started', 'reconciliation_completed', 'reconciliation_released',
  'projection_repaired',
]);

function malformed(message: string): never {
  throw new RuntimeMissionRunLedgerError('RUNTIME_RUN_LEDGER_RECORD_MALFORMED', message);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function isPersistedIdentity(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= MAX_IDENTITY_LENGTH;
}

/**
 * Legacy v1 events predate approval-bound claims. Their digest is verified over
 * the original bytes above, then the missing binding is normalized to null.
 */
function decodeClaimRef(value: unknown): RuntimeMissionRunClaimRef | null {
  if (value === null) return null;
  if (!isPlainObject(value) || !hasOnlyKeys(value, [
    'idempotencyKeyHash',
    'payloadHash',
    'downstreamOperationType',
    'approvalAuthorityBindingHash',
    'claimId',
  ])) {
    malformed('Durable run ledger claim reference is malformed.');
  }
  const bindingHash = value.approvalAuthorityBindingHash ?? null;
  if (
    typeof value.idempotencyKeyHash !== 'string'
    || !SHA256_HEX_PATTERN.test(value.idempotencyKeyHash)
    || typeof value.payloadHash !== 'string'
    || !SHA256_HEX_PATTERN.test(value.payloadHash)
    || !isPersistedIdentity(value.downstreamOperationType)
    || (value.claimId !== null && !isPersistedIdentity(value.claimId))
    || (bindingHash !== null
      && (typeof bindingHash !== 'string' || !SHA256_HEX_PATTERN.test(bindingHash)))
  ) {
    malformed('Durable run ledger claim reference is malformed.');
  }
  return {
    idempotencyKeyHash: value.idempotencyKeyHash,
    payloadHash: value.payloadHash,
    downstreamOperationType: value.downstreamOperationType,
    approvalAuthorityBindingHash: bindingHash,
    claimId: value.claimId,
  };
}

function decodeApprovalAuthorityRef(
  value: unknown
): RuntimeMissionRunApprovalAuthorityRef | null {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value) || !hasOnlyKeys(value, [
    'checkpointId',
    'approvalRequestId',
    'manifestHash',
    'observationHash',
    'bindingHash',
    'repositoryId',
    'expectedHead',
    'evidenceHash',
    'refusalSignature',
  ])) {
    malformed('Durable run ledger approval authority reference is malformed.');
  }
  if (
    !isPersistedIdentity(value.checkpointId)
    || !isPersistedIdentity(value.approvalRequestId)
    || typeof value.manifestHash !== 'string'
    || !SHA256_HEX_PATTERN.test(value.manifestHash)
    || (value.observationHash !== null
      && (typeof value.observationHash !== 'string'
        || !SHA256_HEX_PATTERN.test(value.observationHash)))
    || (value.bindingHash !== null
      && (typeof value.bindingHash !== 'string' || !SHA256_HEX_PATTERN.test(value.bindingHash)))
    || typeof value.repositoryId !== 'string'
    || !SHA256_HEX_PATTERN.test(value.repositoryId)
    || typeof value.expectedHead !== 'string'
    || !COMMIT_HEX_PATTERN.test(value.expectedHead)
    || typeof value.evidenceHash !== 'string'
    || !SHA256_HEX_PATTERN.test(value.evidenceHash)
    || (value.refusalSignature !== null
      && (typeof value.refusalSignature !== 'string'
        || !SHA256_HEX_PATTERN.test(value.refusalSignature)))
  ) {
    malformed('Durable run ledger approval authority reference is malformed.');
  }
  return {
    checkpointId: value.checkpointId,
    approvalRequestId: value.approvalRequestId,
    manifestHash: value.manifestHash,
    observationHash: value.observationHash,
    bindingHash: value.bindingHash,
    repositoryId: value.repositoryId,
    expectedHead: value.expectedHead,
    evidenceHash: value.evidenceHash,
    refusalSignature: value.refusalSignature,
  };
}

function checkApprovalAuthorityEvent(
  eventType: RuntimeMissionRunEventType,
  claim: RuntimeMissionRunClaimRef | null,
  authority: RuntimeMissionRunApprovalAuthorityRef | null
): string | null {
  const authorityEvent = eventType === 'approval_pending'
    || eventType === 'approval_resume_requested'
    || eventType === 'approval_authority_accepted'
    || eventType === 'approval_authority_refused';
  if (authorityEvent && authority === null) {
    return `Durable run ledger event "${eventType}" has no approval authority reference.`;
  }
  if (authority === null) return null;

  if (eventType === 'approval_pending') {
    if (
      claim !== null
      || authority.observationHash !== null
      || authority.bindingHash !== null
      || authority.refusalSignature !== null
    ) {
      return 'An approval-pending event must not claim or project observed approval authority.';
    }
    return null;
  }
  if (eventType === 'approval_resume_requested') {
    if (
      claim !== null
      || authority.observationHash === null
      || authority.bindingHash === null
      || authority.refusalSignature !== null
    ) {
      return 'An approval-resume event must project complete, unclaimed approval authority.';
    }
    return null;
  }
  if (eventType === 'approval_authority_accepted') {
    if (
      claim === null
      || authority.observationHash === null
      || authority.bindingHash === null
      || authority.refusalSignature !== null
      || claim.approvalAuthorityBindingHash !== authority.bindingHash
    ) {
      return 'An accepted approval authority event does not match its durable claim binding.';
    }
    return null;
  }
  if (eventType === 'approval_authority_refused') {
    if (
      claim === null
      || authority.observationHash === null
      || authority.bindingHash === null
      || authority.refusalSignature === null
      || claim.approvalAuthorityBindingHash !== authority.bindingHash
      || authority.refusalSignature !== authority.evidenceHash
    ) {
      return 'A refused approval authority event must bind its exact claim, observation, and refusal evidence.';
    }
    return null;
  }

  if (
    claim !== null
    && authority.bindingHash !== null
    && claim.approvalAuthorityBindingHash !== authority.bindingHash
  ) {
    return 'Durable run ledger claim and approval authority binding hashes disagree.';
  }
  return null;
}

interface RuntimeMissionRunSemanticEvent {
  type: RuntimeMissionRunEventType;
  claim: RuntimeMissionRunClaimRef | null;
  approvalAuthority: RuntimeMissionRunApprovalAuthorityRef | null;
}

function sameClaimRef(
  left: RuntimeMissionRunClaimRef | null,
  right: RuntimeMissionRunClaimRef | null
): boolean {
  if (left === null || right === null) return left === right;
  return left.idempotencyKeyHash === right.idempotencyKeyHash
    && left.payloadHash === right.payloadHash
    && left.downstreamOperationType === right.downstreamOperationType
    && left.approvalAuthorityBindingHash === right.approvalAuthorityBindingHash
    && left.claimId === right.claimId;
}

function sameApprovalAuthorityRef(
  left: RuntimeMissionRunApprovalAuthorityRef | null,
  right: RuntimeMissionRunApprovalAuthorityRef | null
): boolean {
  if (left === null || right === null) return left === right;
  return left.checkpointId === right.checkpointId
    && left.approvalRequestId === right.approvalRequestId
    && left.manifestHash === right.manifestHash
    && left.observationHash === right.observationHash
    && left.bindingHash === right.bindingHash
    && left.repositoryId === right.repositoryId
    && left.expectedHead === right.expectedHead
    && left.evidenceHash === right.evidenceHash
    && left.refusalSignature === right.refusalSignature;
}

function sameApprovalAuthorityBindingTuple(
  left: RuntimeMissionRunApprovalAuthorityRef | null,
  right: RuntimeMissionRunApprovalAuthorityRef | null
): boolean {
  if (left === null || right === null) return left === right;
  return left.checkpointId === right.checkpointId
    && left.approvalRequestId === right.approvalRequestId
    && left.manifestHash === right.manifestHash
    && left.observationHash === right.observationHash
    && left.bindingHash === right.bindingHash
    && left.repositoryId === right.repositoryId
    && left.expectedHead === right.expectedHead;
}

/**
 * Enforces the approval invariants that depend on adjacent event content rather
 * than event vocabulary alone. A non-null claim binding identifies an
 * approval-bound execution; legacy and genuinely non-approval claims keep the
 * existing direct claim-to-adapter path.
 */
function checkApprovalAuthorityTransition(
  history: readonly RuntimeMissionRunSemanticEvent[],
  next: RuntimeMissionRunSemanticEvent
): string | null {
  const previous = history[history.length - 1] ?? null;
  const previousClaimBinding = previous?.claim?.approvalAuthorityBindingHash ?? null;
  const previousAuthorityBinding = previous?.approvalAuthority?.bindingHash ?? null;
  const nextClaimBinding = next.claim?.approvalAuthorityBindingHash ?? null;
  const nextAuthorityBinding = next.approvalAuthority?.bindingHash ?? null;

  if (next.type === 'claim_acquired') {
    if (previous?.type === 'approval_resume_requested') {
      if (
        previousAuthorityBinding === null
        || nextClaimBinding !== previousAuthorityBinding
      ) {
        return 'An approval resume must acquire a claim bound to that exact approval authority.';
      }
    } else if (nextClaimBinding !== null || nextAuthorityBinding !== null) {
      return 'An approval-bound claim must immediately follow its approval resume request.';
    }
  }

  if (
    next.type === 'approval_authority_accepted'
    || next.type === 'approval_authority_refused'
  ) {
    const resume = history[history.length - 2] ?? null;
    if (
      previous?.type !== 'claim_acquired'
      || previous.claim === null
      || !sameClaimRef(previous.claim, next.claim)
    ) {
      return 'An approval authority decision must bind the exact claim acquired immediately before it.';
    }
    if (
      resume?.type !== 'approval_resume_requested'
      || !sameApprovalAuthorityBindingTuple(
        resume.approvalAuthority,
        next.approvalAuthority
      )
    ) {
      return 'An approval authority decision must preserve the exact authority tuple from its resume request.';
    }
  }

  if (next.type === 'adapter_started') {
    const approvalBound = previousClaimBinding !== null
      || previousAuthorityBinding !== null
      || nextClaimBinding !== null
      || nextAuthorityBinding !== null;
    if (
      approvalBound
      && (
        previous?.type !== 'approval_authority_accepted'
        || previous.claim === null
        || !sameClaimRef(previous.claim, next.claim)
      )
    ) {
      return 'An approval-bound adapter start must immediately follow acceptance of the exact claim authority.';
    }
  }

  if (next.type === 'unresolved' && previous?.type === 'claim_acquired') {
    const resume = history[history.length - 2] ?? null;
    if (previous.claim === null || !sameClaimRef(previous.claim, next.claim)) {
      return 'A direct claimed-to-unresolved transition must preserve the exact acquired claim.';
    }
    if (previousClaimBinding === null) {
      return next.approvalAuthority === null
        ? null
        : 'A nonapproval claimed-to-unresolved transition cannot project approval authority.';
    }
    if (
      resume?.type !== 'approval_resume_requested'
      || !sameApprovalAuthorityBindingTuple(resume.approvalAuthority, next.approvalAuthority)
    ) {
      return 'A direct approval claimed-to-unresolved transition must preserve the exact resume authority.';
    }
    if (
      next.approvalAuthority?.refusalSignature !== null
      && next.approvalAuthority?.refusalSignature !== undefined
      && next.approvalAuthority.refusalSignature !== next.approvalAuthority.evidenceHash
    ) {
      return 'A direct approval abandon carries an invalid refusal evidence signature.';
    }
    return null;
  }

  if (next.type === 'unresolved' && previous?.type === 'approval_authority_accepted') {
    if (
      previous.claim === null
      || !sameClaimRef(previous.claim, next.claim)
      || !sameApprovalAuthorityRef(previous.approvalAuthority, next.approvalAuthority)
    ) {
      return 'A pre-adapter accepted-to-unresolved transition must preserve the exact accepted claim and authority.';
    }
    return null;
  }

  if (next.type === 'unresolved' && previous?.type === 'adapter_returned') {
    if (previous.claim === null || !sameClaimRef(previous.claim, next.claim)) {
      return 'A known adapter failure with unproven claim retirement must preserve the exact execution claim.';
    }
    return null;
  }

  if (next.type === 'refused' || next.type === 'unresolved') {
    if (previous?.type === 'approval_authority_refused') {
      if (
        previous.claim === null
        || previous.approvalAuthority === null
        || !sameClaimRef(previous.claim, next.claim)
        || !sameApprovalAuthorityRef(previous.approvalAuthority, next.approvalAuthority)
      ) {
        return 'An approval-refusal outcome must preserve the exact refused claim and authority evidence.';
      }
    } else if (next.approvalAuthority?.refusalSignature !== null
      && next.approvalAuthority?.refusalSignature !== undefined) {
      return 'A signed approval-refusal outcome must immediately follow its authority-refused event.';
    }
  }

  return null;
}

function semanticEventForTransition(
  transition: RuntimeMissionRunTransition
): RuntimeMissionRunSemanticEvent {
  return {
    type: transition.type,
    claim: boundClaimRef(transition.claim ?? null),
    approvalAuthority: boundApprovalAuthorityRef(transition.approvalAuthority ?? null),
  };
}

function decodeEvent(raw: string): RuntimeMissionRunEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_MALFORMED',
      'Durable run ledger event is not valid JSON.'
    );
  }
  if (!isPlainObject(parsed)) malformed('Durable run ledger event is not a JSON object.');
  if (parsed.schemaVersion !== RUNTIME_MISSION_RUN_LEDGER_SCHEMA_VERSION) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_UNKNOWN_SCHEMA',
      'Durable run ledger event declares an unsupported schema version; expected '
      + `${RUNTIME_MISSION_RUN_LEDGER_SCHEMA_VERSION}.`
    );
  }
  // The digest covers every field except itself, schema version included, so a
  // record whose identity, scope or detail was modified after the write no
  // longer matches and is rejected.
  const { digest, ...signed } = parsed;
  if (typeof digest !== 'string' || digest !== digestOf(signed)) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_RECORD_INTEGRITY_FAILED',
      'Durable run ledger event failed its integrity digest.'
    );
  }
  const event = signed as unknown as RuntimeMissionRunEvent;
  if (
    typeof event.runId !== 'string'
    || typeof event.missionId !== 'string'
    || typeof event.eventId !== 'string'
    || typeof event.recordedAt !== 'string'
    || typeof event.ownerId !== 'string'
    || !Number.isSafeInteger(event.sequence)
    || event.sequence < 1
    || typeof event.type !== 'string'
    || !EVENT_TYPES.has(event.type)
    || !isPlainObject(event.scope)
  ) {
    malformed('Durable run ledger event is not a well-formed transition.');
  }
  const claim = decodeClaimRef(event.claim);
  const approvalAuthority = decodeApprovalAuthorityRef(event.approvalAuthority);
  const authorityReason = checkApprovalAuthorityEvent(event.type, claim, approvalAuthority);
  if (authorityReason) malformed(authorityReason);
  return { ...event, claim, approvalAuthority };
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

/**
 * Path segments are SHA-256 digests, so no caller-supplied byte ever reaches
 * the filesystem as a path segment. Traversal (`..`, absolute paths, drive
 * letters, NTFS streams) is structurally impossible rather than filtered.
 */
function hashFor(domain: string, value: string): string {
  return createHash('sha256').update(`${domain} ${value}`).digest('hex');
}

/**
 * Creates a durable, restart-readable Agent Run Ledger.
 *
 * The ledger records what happened; it is never consulted to decide whether an
 * adapter may run. That decision belongs to the durable idempotency claim.
 */
export function createDurableMissionRunLedger(
  options: DurableMissionRunLedgerOptions
): RuntimeMissionRunLedger {
  if (typeof options.stateDir !== 'string' || options.stateDir.trim().length === 0) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_STATE_DIR_INVALID',
      'stateDir must be a non-empty path.'
    );
  }
  const maxEventBytes = options.maxEventBytes ?? RUNTIME_MISSION_RUN_LEDGER_DEFAULT_MAX_EVENT_BYTES;
  if (!Number.isInteger(maxEventBytes) || maxEventBytes <= 0) {
    throw new RuntimeMissionRunLedgerError(
      'RUNTIME_RUN_LEDGER_STATE_DIR_INVALID',
      'maxEventBytes must be a positive integer.'
    );
  }
  const ownerId = options.ownerId ?? `${hostname()}#${process.pid}`;
  const runsDir = resolve(options.stateDir, 'runs');
  const indexDir = resolve(options.stateDir, 'run-index');
  ensureDirectory(runsDir);
  ensureDirectory(indexDir);

  /** Defense in depth: the digest already guarantees this, so a miss is a bug. */
  function containedPath(root: string, ...segments: string[]): string {
    const candidate = resolve(root, ...segments);
    if (!candidate.startsWith(root + sep)) {
      throw new RuntimeMissionRunLedgerError(
        'RUNTIME_RUN_LEDGER_PATH_ESCAPE',
        'Resolved durable run ledger path escapes the configured state directory.'
      );
    }
    return candidate;
  }

  const runDirFor = (runId: string): string =>
    containedPath(runsDir, hashFor('runtime-mission-run-v1', runId));
  const missionIndexDirFor = (missionId: string): string =>
    containedPath(indexDir, hashFor('runtime-mission-run-index-v1', missionId));
  const eventPathFor = (runId: string, sequence: number): string =>
    containedPath(runsDir, hashFor('runtime-mission-run-v1', runId), `${String(sequence).padStart(6, '0')}.json`);

  function readEventAt(runId: string, fileName: string): RuntimeMissionRunEvent | undefined {
    const raw = readStateFile(containedPath(runDirFor(runId), fileName), maxEventBytes);
    return raw === undefined ? undefined : decodeEvent(raw);
  }

  function readRun(runId: string): RuntimeMissionRun | undefined {
    const entries = listDirectory(runDirFor(runId));
    const eventFiles = entries.filter((name) => EVENT_FILE_PATTERN.test(name)).sort();
    if (eventFiles.length === 0) {
      // A directory holding only staging files is a run whose first event was
      // never published; `beginRun` threw, so it provably never executed.
      // Anything else in there is state we do not understand, and unknown state
      // is never reported as "no run".
      if (entries.some((name) => !name.endsWith('.tmp'))) {
        malformed('Durable run ledger directory holds no readable events.');
      }
      return undefined;
    }
    if (eventFiles.length > RUNTIME_MISSION_RUN_LEDGER_MAX_EVENTS) {
      throw new RuntimeMissionRunLedgerError(
        'RUNTIME_RUN_LEDGER_RUN_LIMIT_EXCEEDED',
        `Run holds ${eventFiles.length} events, above the ${RUNTIME_MISSION_RUN_LEDGER_MAX_EVENTS} bound.`
      );
    }

    const events: RuntimeMissionRunEvent[] = [];
    const eventTypes: RuntimeMissionRunEventType[] = [];
    const semanticEvents: RuntimeMissionRunSemanticEvent[] = [];
    for (const [index, fileName] of eventFiles.entries()) {
      const event = readEventAt(runId, fileName);
      // The file was listed a moment ago. Its disappearance is not "no event".
      if (!event) malformed(`Durable run ledger event ${fileName} vanished while the run was being read.`);
      if (event.sequence !== index + 1) {
        malformed(`Durable run ledger events are not contiguous at sequence ${event.sequence}.`);
      }
      if (event.runId !== runId) malformed('Durable run ledger event belongs to a different run.');
      if (index > 0 && event.missionId !== events[0]!.missionId) {
        malformed('Durable run ledger events disagree about their mission.');
      }
      const transitionReason = checkMissionRunTransition(eventTypes, event.type);
      if (transitionReason) malformed(transitionReason);
      const semanticEvent: RuntimeMissionRunSemanticEvent = {
        type: event.type,
        claim: event.claim,
        approvalAuthority: event.approvalAuthority ?? null,
      };
      const authorityTransitionReason = checkApprovalAuthorityTransition(
        semanticEvents,
        semanticEvent
      );
      if (authorityTransitionReason) malformed(authorityTransitionReason);
      events.push(event);
      eventTypes.push(event.type);
      semanticEvents.push(semanticEvent);
    }

    const first = events[0]!;
    const last = events[events.length - 1]!;
    if (first.type !== 'received') malformed('Durable run ledger history does not start at "received".');
    return {
      runId,
      missionId: first.missionId,
      state: runStateForMissionRunEvent(last.type),
      terminal: isTerminalMissionRunEvent(last.type),
      execution: events.some((event) => event.type === 'claim_acquired'),
      scope: first.scope,
      createdAt: first.recordedAt,
      updatedAt: last.recordedAt,
      events,
    };
  }

  function listRuns(missionId: string): RuntimeMissionRun[] {
    const dir = missionIndexDirFor(requireIdentity(missionId, 'missionId'));
    const runs: RuntimeMissionRun[] = [];
    for (const name of listDirectory(dir).filter((entry) => entry.endsWith('.json')).sort()) {
      const raw = readStateFile(containedPath(dir, name), maxEventBytes);
      if (raw === undefined) continue;
      const indexed = decodeEvent(raw);
      const run = readRun(indexed.runId);
      // Every index entry is a hard link to a published first event, so the run
      // it names must exist. A missing run is corruption, not an absent run.
      if (!run) malformed(`Mission index references run ${indexed.runId}, which holds no events.`);
      runs.push(run);
    }
    return runs.sort((left, right) => (
      left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
    ));
  }

  function publishEvent(
    runId: string,
    missionId: string,
    sequence: number,
    scope: RuntimeMissionRunScope,
    transition: RuntimeMissionRunTransition,
    semanticEvent = semanticEventForTransition(transition)
  ): { eventPath: string; stagedPath: string; semanticEvent: RuntimeMissionRunSemanticEvent } {
    const { claim, approvalAuthority } = semanticEvent;
    const authorityReason = checkApprovalAuthorityEvent(
      transition.type,
      claim,
      approvalAuthority
    );
    if (authorityReason) {
      throw new RuntimeMissionRunLedgerError(
        'RUNTIME_RUN_LEDGER_INVALID_TRANSITION',
        authorityReason
      );
    }
    const signed = {
      schemaVersion: RUNTIME_MISSION_RUN_LEDGER_SCHEMA_VERSION,
      runId,
      missionId,
      sequence,
      eventId: randomUUID(),
      type: transition.type,
      recordedAt: new Date().toISOString(),
      ownerId,
      scope,
      claim,
      detail: transition.detail
        ? { code: boundedText(transition.detail.code), message: boundedText(transition.detail.message) }
        : null,
      result: transition.result ?? null,
      replayedFromRunId: transition.replayedFromRunId ?? null,
      approvalAuthority,
      reconciliation: transition.reconciliation ?? null,
    };
    const serialized = JSON.stringify({ ...signed, digest: digestOf(signed) });
    if (Buffer.byteLength(serialized, 'utf8') > maxEventBytes) {
      throw new RuntimeMissionRunLedgerError(
        'RUNTIME_RUN_LEDGER_RECORD_TOO_LARGE_TO_WRITE',
        `Run ledger event exceeds the ${maxEventBytes} byte bound; raise maxEventBytes to persist it.`
      );
    }
    const runDir = runDirFor(runId);
    ensureDirectory(runDir);
    const stagedPath = stageFile(runDir, serialized);
    const eventPath = eventPathFor(runId, sequence);
    try {
      publishExclusive(
        stagedPath,
        eventPath,
        `Run ${runId} already has an event at sequence ${sequence}; refusing to overwrite recorded history.`
      );
    } catch (error) {
      removeQuietly(stagedPath);
      throw error;
    }
    return { eventPath, stagedPath, semanticEvent };
  }

  /**
   * The append-only writer. `history` is seeded either empty (a new run) or
   * from disk (a reopened run); the exclusive publish is what guarantees no
   * second writer can slip an event in behind it either way.
   */
  function createHandle(
    runId: string,
    missionId: string,
    scope: RuntimeMissionRunScope,
    history: RuntimeMissionRunSemanticEvent[]
  ): RuntimeMissionRunHandle {
    return {
      runId,
      record(transition: RuntimeMissionRunTransition): void {
        const reason = checkMissionRunTransition(
          history.map((event) => event.type),
          transition.type
        );
        if (reason) {
          throw new RuntimeMissionRunLedgerError('RUNTIME_RUN_LEDGER_INVALID_TRANSITION', reason);
        }
        const semanticEvent = semanticEventForTransition(transition);
        const authorityReason = checkApprovalAuthorityEvent(
          semanticEvent.type,
          semanticEvent.claim,
          semanticEvent.approvalAuthority
        );
        if (authorityReason) {
          throw new RuntimeMissionRunLedgerError(
            'RUNTIME_RUN_LEDGER_INVALID_TRANSITION',
            authorityReason
          );
        }
        const authorityTransitionReason = checkApprovalAuthorityTransition(
          history,
          semanticEvent
        );
        if (authorityTransitionReason) {
          throw new RuntimeMissionRunLedgerError(
            'RUNTIME_RUN_LEDGER_INVALID_TRANSITION',
            authorityTransitionReason
          );
        }
        const sequence = history.length + 1;
        if (sequence > RUNTIME_MISSION_RUN_LEDGER_MAX_EVENTS) {
          throw new RuntimeMissionRunLedgerError(
            'RUNTIME_RUN_LEDGER_RUN_LIMIT_EXCEEDED',
            `Run ${runId} reached the ${RUNTIME_MISSION_RUN_LEDGER_MAX_EVENTS} event bound.`
          );
        }
        const published = publishEvent(
          runId,
          missionId,
          sequence,
          scope,
          transition,
          semanticEvent
        );
        removeQuietly(published.stagedPath);
        history.push(published.semanticEvent);
      },
    };
  }

  return {
    beginRun(input: RuntimeMissionRunBegin): RuntimeMissionRunHandle {
      const missionId = requireIdentity(input.missionId, 'missionId');
      const scope = boundScope(input.scope);
      const runId = randomUUID();
      const history: RuntimeMissionRunSemanticEvent[] = [];

      const { stagedPath, eventPath, semanticEvent } = publishEvent(
        runId,
        missionId,
        1,
        scope,
        { type: 'received' }
      );
      history.push(semanticEvent);
      try {
        // The mission index is a *hard link to the run's first event*, so it can
        // never disagree with the run it points at and needs no schema of its
        // own. It is published after the event: a lost index entry leaves an
        // existing-but-unlisted run that provably never executed (beginRun
        // throws, so the mission fails closed before any claim or adapter call),
        // whereas the reverse order would leave an index entry pointing at
        // nothing — state a reader could not distinguish from corruption.
        const missionDir = missionIndexDirFor(missionId);
        ensureDirectory(missionDir);
        publishExclusive(
          eventPath,
          containedPath(missionDir, `${hashFor('runtime-mission-run-v1', runId)}.json`),
          `Mission ${missionId} already indexes run ${runId}.`
        );
      } finally {
        removeQuietly(stagedPath);
      }

      return createHandle(runId, missionId, scope, history);
    },

    appendToRun(runId: string): RuntimeMissionRunHandle {
      const existing = readRun(requireIdentity(runId, 'runId'));
      if (!existing) {
        throw new RuntimeMissionRunLedgerError(
          'RUNTIME_RUN_LEDGER_INVALID_IDENTITY',
          `Run ${runId} does not exist, so there is no history to append to.`
        );
      }
      return createHandle(
        runId,
        existing.missionId,
        existing.scope,
        existing.events.map((event) => ({
          type: event.type,
          claim: event.claim,
          approvalAuthority: event.approvalAuthority ?? null,
        }))
      );
    },

    getRun(runId: string): RuntimeMissionRun | undefined {
      return readRun(requireIdentity(runId, 'runId'));
    },

    listRunsByMission(missionId: string): RuntimeMissionRun[] {
      return listRuns(missionId);
    },

    listMissionIds(): string[] {
      const missionIds = new Set<string>();
      for (const missionDir of listDirectory(indexDir).sort()) {
        const dir = containedPath(indexDir, missionDir);
        // Every index entry is a hard link to a run's first event, so reading
        // one recovers the exact mission id without a separate index schema.
        for (const name of listDirectory(dir).filter((entry) => entry.endsWith('.json')).sort()) {
          const raw = readStateFile(containedPath(dir, name), maxEventBytes);
          if (raw === undefined) continue;
          missionIds.add(decodeEvent(raw).missionId);
          break;
        }
      }
      return [...missionIds].sort();
    },

    findExecutionRun(missionId: string): RuntimeMissionRun | undefined {
      // `failed` and `refused` are the only terminal states whose claim was
      // released, and both are reachable only without entering the adapter.
      // Those runs stay in the history but no longer hold authority, so a
      // corrected retry after either is not counted as a duplicate.
      const executions = listRuns(missionId).filter(
        (run) => run.execution && run.state !== 'failed' && run.state !== 'refused'
      );
      if (executions.length > 1) {
        throw new RuntimeMissionRunLedgerError(
          'RUNTIME_RUN_LEDGER_DUPLICATE_EXECUTION',
          `Mission ${missionId} has ${executions.length} runs holding execution authority; `
          + 'at-most-once execution cannot be proven from this state.'
        );
      }
      return executions[0];
    },
  };
}
