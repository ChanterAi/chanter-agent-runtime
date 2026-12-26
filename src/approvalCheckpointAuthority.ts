/**
 * Persisted approval checkpoint authority contracts.
 *
 * This module owns only bounded wire shapes, deterministic hashes, immutable
 * store capability types, and synchronous read-only Git inspection. Mission
 * execution and filesystem publication remain in their existing owners.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize, parse, resolve, sep, win32 } from 'node:path';

import {
  normalizeRuntimeApprovalAuthenticity,
  type RuntimeApprovalAuthenticity,
} from './approvalIssuerAuthenticity.js';

export const APPROVAL_CHECKPOINT_MANIFEST_SCHEMA_VERSION =
  'chanter.runtime.approval-checkpoint.v1' as const;
export const APPROVAL_OBSERVATION_SCHEMA_VERSION =
  'chanter.runtime.approval-observation.v1' as const;
export const APPROVAL_AUTHORITY_EVIDENCE_SCHEMA_VERSION =
  'chanter.runtime.approval-authority-evidence.v1' as const;
export const APPROVAL_AUTHORITY_STORE_CAPABILITY = 'durable-filesystem-v1' as const;
export const APPROVAL_CLEAN_STATE_POLICY = 'tracked_and_untracked' as const;

export const APPROVAL_CHECKPOINT_MANIFEST_HASH_DOMAIN =
  'chanter-runtime-approval-checkpoint-manifest-v1' as const;
export const APPROVAL_OBSERVATION_HASH_DOMAIN =
  'chanter-runtime-approval-observation-v1' as const;
export const APPROVAL_AUTHORITY_BINDING_HASH_DOMAIN =
  'chanter-runtime-approval-authority-binding-v1' as const;
export const APPROVAL_AUTHORITY_EVIDENCE_HASH_DOMAIN =
  'chanter-runtime-approval-authority-evidence-v1' as const;
export const APPROVAL_REPOSITORY_ID_HASH_DOMAIN =
  'chanter-runtime-approval-repository-id-v1' as const;

export const APPROVAL_AUTHORITY_LIMITS = Object.freeze({
  identifier: 256,
  idempotencyKey: 512,
  repositoryRoot: 2_048,
  note: 1_024,
  evidenceReferences: 16,
  recordBytes: 65_536,
  gitOutputBytes: 4_194_304,
});

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UTC_MILLIS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const WINDOWS_DEVICE_PATH_PATTERN = /^(?:\\\\[.?]\\|\\[.?]\\)/;
const ZERO_SHA256 = '0'.repeat(64);

interface PinnedGitExecutable {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modifiedNanoseconds: bigint;
}

interface PinnedTemporaryDirectory {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
}

const TRUSTED_GIT_SEARCH_PATH = process.env.PATH ?? '';
const TRUSTED_GIT_PATHEXT = process.env.PATHEXT ?? '';

/** Resolves Git once at module bootstrap; later caller PATH changes are ignored. */
function pinGitExecutable(searchPath: string): PinnedGitExecutable | null {
  const executableName = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const rawEntry of searchPath.split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"|"$/g, '');
    if (!isAbsolute(entry)) continue;
    try {
      const realPath = realpathSync.native(join(entry, executableName));
      const stat = lstatSync(realPath, { bigint: true });
      if (!stat.isFile()) continue;
      if (process.platform !== 'win32' && (stat.mode & 0o111n) === 0n) continue;
      return {
        path: realPath,
        device: stat.dev,
        inode: stat.ino,
        size: stat.size,
        modifiedNanoseconds: stat.mtimeNs,
      };
    } catch {
      // Search the next absolute bootstrap PATH entry.
    }
  }
  return null;
}

const PINNED_GIT_EXECUTABLE = pinGitExecutable(TRUSTED_GIT_SEARCH_PATH);

function pinTemporaryDirectory(path: string): PinnedTemporaryDirectory | null {
  try {
    const realPath = realpathSync.native(path);
    const stat = lstatSync(realPath, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return { path: realPath, device: stat.dev, inode: stat.ino };
  } catch {
    return null;
  }
}

/** `tmpdir()` is environment-derived, so capture and pin it at bootstrap too. */
const PINNED_TEMPORARY_DIRECTORY = pinTemporaryDirectory(tmpdir());

export type ApprovalAuthorityErrorCode =
  | 'APPROVAL_INVALID_TYPE'
  | 'APPROVAL_UNKNOWN_FIELD'
  | 'APPROVAL_MISSING_FIELD'
  | 'APPROVAL_UNSUPPORTED_SCHEMA'
  | 'APPROVAL_INVALID_IDENTIFIER'
  | 'APPROVAL_INVALID_HASH'
  | 'APPROVAL_INVALID_TIMESTAMP'
  | 'APPROVAL_INVALID_PATH'
  | 'APPROVAL_UNSAFE_REPOSITORY_ROOT'
  | 'APPROVAL_FIELD_TOO_LARGE'
  | 'APPROVAL_RECORD_OVERSIZED'
  | 'APPROVAL_INVALID_EVIDENCE_REFERENCE'
  | 'APPROVAL_EVIDENCE_HASH_MISMATCH'
  | 'APPROVAL_CHECKPOINT_MISSING'
  | 'APPROVAL_OBSERVATION_MISSING'
  | 'APPROVAL_REJECTED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_REQUEST_MISMATCH'
  | 'APPROVAL_MISSION_MISMATCH'
  | 'APPROVAL_OPERATION_STEP_MISMATCH'
  | 'APPROVAL_CHECKPOINT_MISMATCH'
  | 'APPROVAL_REPOSITORY_MISMATCH'
  | 'APPROVAL_POLICY_MISMATCH'
  | 'APPROVAL_EXPECTED_HEAD_MISMATCH'
  | 'APPROVAL_REPOSITORY_HEAD_UNAVAILABLE'
  | 'APPROVAL_REPOSITORY_ID_UNAVAILABLE'
  | 'APPROVAL_REPOSITORY_STATE_UNAVAILABLE'
  | 'APPROVAL_REPOSITORY_TRACKED_DIRTY'
  | 'APPROVAL_REPOSITORY_UNTRACKED_CONFLICT'
  | 'APPROVAL_MANIFEST_HASH_MISMATCH'
  | 'APPROVAL_OBSERVATION_HASH_MISMATCH'
  | 'APPROVAL_AUTHENTICITY_MALFORMED'
  | 'APPROVAL_AUTHORITY_BINDING_MISMATCH'
  | 'APPROVAL_NON_DURABLE_EXECUTION'
  | 'APPROVAL_NON_CLAIM_STORE'
  | 'APPROVAL_IDEMPOTENCY_KEY_MISSING'
  | 'APPROVAL_IMMUTABLE_PUBLICATION_CONFLICT'
  | 'APPROVAL_CLAIM_OWNERSHIP_LOST';

export interface ApprovalAuthorityValidationIssue {
  readonly code: ApprovalAuthorityErrorCode;
  readonly field: string;
  readonly message: string;
}

/** Stable, bounded failure. Inspector failures never include a repository path. */
export class ApprovalCheckpointAuthorityError extends Error {
  readonly code: ApprovalAuthorityErrorCode;
  readonly field: string;
  readonly issues: readonly ApprovalAuthorityValidationIssue[];

  constructor(
    code: ApprovalAuthorityErrorCode,
    message: string,
    field = '$',
    issues: readonly ApprovalAuthorityValidationIssue[] = [{ code, field, message }],
  ) {
    super(message);
    this.name = 'ApprovalCheckpointAuthorityError';
    this.code = code;
    this.field = field;
    this.issues = Object.freeze(issues.map((issue) => Object.freeze({ ...issue })));
  }
}

export type ApprovalAuthorityJsonValue =
  | null
  | boolean
  | number
  | string
  | ApprovalAuthorityJsonValue[]
  | { [key: string]: ApprovalAuthorityJsonValue };

export interface RuntimeApprovalEvidenceReference {
  readonly evidenceId: string;
  readonly kind: string;
  readonly sha256: string;
}

export interface RuntimeApprovalCheckpointManifest {
  readonly schemaVersion: typeof APPROVAL_CHECKPOINT_MANIFEST_SCHEMA_VERSION;
  readonly missionId: string;
  readonly operationId: string;
  readonly action: string;
  readonly stepId: string;
  readonly checkpointId: string;
  readonly repositoryId: string;
  readonly repositoryRoot: string;
  readonly expectedHead: string;
  readonly cleanStatePolicy: typeof APPROVAL_CLEAN_STATE_POLICY;
  readonly approvalRequestId: string;
  readonly approvalPolicyId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
  readonly createdAt: string;
  readonly manifestHash: string;
}

export type RuntimeApprovalCheckpointManifestDraft = Omit<
  RuntimeApprovalCheckpointManifest,
  'schemaVersion' | 'manifestHash' | 'evidenceReferences'
> & {
  readonly evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
};

export type RuntimeApprovalObservationStatus = 'approved' | 'rejected';

export interface RuntimeApprovalObservation {
  readonly schemaVersion: typeof APPROVAL_OBSERVATION_SCHEMA_VERSION;
  readonly approvalRequestId: string;
  readonly checkpointId: string;
  readonly missionId: string;
  readonly operationId: string;
  readonly action: string;
  readonly stepId: string;
  readonly repositoryId: string;
  readonly expectedHead: string;
  readonly approvalPolicyId: string;
  readonly status: RuntimeApprovalObservationStatus;
  readonly approverId: string | null;
  readonly note: string | null;
  readonly evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
  readonly checkpointManifestHash: string;
  readonly observedAt: string;
  /**
   * Optional temporal bound on this approval, canonical UTC millis, strictly
   * later than `observedAt`.
   *
   * Absent — not null — when the approval carries no temporal bound, so an
   * observation written without expiry keeps byte-identical hash material and
   * its original `observationHash` stays verifiable. This mirrors
   * `evaluateTemporalEligibilityV1`, where an absent authorization means no
   * expiry is evaluated.
   */
  readonly approvalExpiresAt?: string;
  readonly observationHash: string;
  /**
   * Issuer authenticity, attached after `observationHash` is computed.
   *
   * Deliberately *not* part of the hash material: the signature is taken over
   * `observationHash`, so including it here would be circular. Excluding it is
   * safe exactly because the signature binds the hash, so an authenticity block
   * lifted from another observation verifies against the wrong hash.
   *
   * Optional in the schema so a legacy unsigned observation stays readable for
   * diagnostics and migration. It can never authorize execution: the Runtime's
   * authority decision requires a verified block.
   */
  readonly authenticity?: RuntimeApprovalAuthenticity;
}

export type RuntimeApprovalObservationDraft = Omit<
  RuntimeApprovalObservation,
  'schemaVersion' | 'observationHash' | 'evidenceReferences'
> & {
  readonly evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
};

export type RuntimeApprovalAuthorityEvidenceEvent =
  | 'checkpoint_persisted'
  | 'approval_observed'
  | 'authority_accepted'
  | 'authority_refused';

export type RuntimeApprovalAuthorityRefusalCode =
  | 'APPROVAL_CHECKPOINT_MISSING'
  | 'APPROVAL_OBSERVATION_MISSING'
  | 'APPROVAL_REJECTED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_REQUEST_MISMATCH'
  | 'APPROVAL_MISSION_MISMATCH'
  | 'APPROVAL_OPERATION_STEP_MISMATCH'
  | 'APPROVAL_CHECKPOINT_MISMATCH'
  | 'APPROVAL_REPOSITORY_MISMATCH'
  | 'APPROVAL_POLICY_MISMATCH'
  | 'APPROVAL_EXPECTED_HEAD_MISMATCH'
  | 'APPROVAL_REPOSITORY_HEAD_UNAVAILABLE'
  | 'APPROVAL_REPOSITORY_ID_UNAVAILABLE'
  | 'APPROVAL_REPOSITORY_STATE_UNAVAILABLE'
  | 'APPROVAL_REPOSITORY_TRACKED_DIRTY'
  | 'APPROVAL_REPOSITORY_UNTRACKED_CONFLICT'
  | 'APPROVAL_MANIFEST_HASH_MISMATCH'
  | 'APPROVAL_OBSERVATION_HASH_MISMATCH'
  | 'APPROVAL_AUTHORITY_BINDING_MISMATCH'
  | 'APPROVAL_AUTHENTICITY_MISSING'
  | 'APPROVAL_AUTHENTICITY_MALFORMED'
  | 'APPROVAL_AUTHENTICITY_SCHEME_UNSUPPORTED'
  | 'APPROVAL_AUTHENTICITY_ISSUER_UNKNOWN'
  | 'APPROVAL_AUTHENTICITY_KEY_UNKNOWN'
  | 'APPROVAL_AUTHENTICITY_ISSUER_SCOPE_MISMATCH'
  | 'APPROVAL_AUTHENTICITY_VERIFICATION_FAILED'
  | 'APPROVAL_AUTHENTICITY_CONFIGURATION_UNAVAILABLE'
  | 'APPROVAL_AUTHENTICITY_CONFIGURATION_INVALID'
  | 'APPROVAL_UNSUPPORTED_SCHEMA'
  | 'APPROVAL_NON_DURABLE_EXECUTION'
  | 'APPROVAL_NON_CLAIM_STORE'
  | 'APPROVAL_IDEMPOTENCY_KEY_MISSING'
  | 'APPROVAL_IMMUTABLE_PUBLICATION_CONFLICT'
  | 'APPROVAL_CLAIM_OWNERSHIP_LOST';

export type RuntimeApprovalAuthorityEvidenceCode =
  | 'APPROVAL_CHECKPOINT_PERSISTED'
  | 'APPROVAL_OBSERVATION_PERSISTED'
  | 'APPROVAL_AUTHORITY_ACCEPTED'
  | RuntimeApprovalAuthorityRefusalCode;

/**
 * Content-addressed transition evidence. It deliberately has no timestamp,
 * owner, PID, command path, or temporary path, so identical decisions hash to
 * identical evidence.
 */
export interface RuntimeApprovalAuthorityEvidence {
  readonly schemaVersion: typeof APPROVAL_AUTHORITY_EVIDENCE_SCHEMA_VERSION;
  readonly event: RuntimeApprovalAuthorityEvidenceEvent;
  readonly code: RuntimeApprovalAuthorityEvidenceCode;
  readonly missionId: string;
  readonly operationId: string;
  readonly action: string;
  readonly stepId: string;
  readonly checkpointId: string;
  readonly approvalRequestId: string;
  readonly repositoryId: string;
  readonly expectedHead: string;
  readonly observedHead: string | null;
  readonly trackedDirty: boolean | null;
  readonly untrackedDirty: boolean | null;
  readonly manifestHash: string;
  readonly observationHash: string | null;
  readonly approvalAuthorityBindingHash: string | null;
  readonly evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
  readonly evidenceHash: string;
}

export type RuntimeApprovalAuthorityEvidenceDraft = Omit<
  RuntimeApprovalAuthorityEvidence,
  'schemaVersion' | 'evidenceHash' | 'evidenceReferences'
> & {
  readonly evidenceReferences: readonly RuntimeApprovalEvidenceReference[];
};

export interface RuntimeApprovalRepositoryInspection {
  readonly repositoryRoot: string;
  readonly repositoryId: string;
  readonly head: string;
  readonly cleanStatePolicy: typeof APPROVAL_CLEAN_STATE_POLICY;
  readonly trackedDirty: boolean;
  readonly untrackedDirty: boolean;
}

export type RuntimeApprovalImmutablePublishResult<T> =
  | { readonly status: 'published' | 'replayed'; readonly value: T }
  | {
    readonly status: 'conflict';
    readonly code: 'APPROVAL_IMMUTABLE_PUBLICATION_CONFLICT';
  };

/** Structural seam implemented only by the durable filesystem mission store. */
export interface RuntimeApprovalCheckpointStore {
  readonly approvalAuthorityCapability: typeof APPROVAL_AUTHORITY_STORE_CAPABILITY;
  getApprovalCheckpointManifest(missionId: string): RuntimeApprovalCheckpointManifest | undefined;
  persistApprovalCheckpointManifest(
    manifest: RuntimeApprovalCheckpointManifest,
  ): RuntimeApprovalImmutablePublishResult<RuntimeApprovalCheckpointManifest>;
  getApprovalObservation(missionId: string): RuntimeApprovalObservation | undefined;
  persistApprovalObservation(
    observation: RuntimeApprovalObservation,
  ): RuntimeApprovalImmutablePublishResult<RuntimeApprovalObservation>;
  getApprovalAuthorityEvidence(evidenceHash: string): RuntimeApprovalAuthorityEvidence | undefined;
  persistApprovalAuthorityEvidence(
    evidence: RuntimeApprovalAuthorityEvidence,
  ): RuntimeApprovalImmutablePublishResult<RuntimeApprovalAuthorityEvidence>;
}

const MANIFEST_FIELDS = new Set([
  'schemaVersion',
  'missionId',
  'operationId',
  'action',
  'stepId',
  'checkpointId',
  'repositoryId',
  'repositoryRoot',
  'expectedHead',
  'cleanStatePolicy',
  'approvalRequestId',
  'approvalPolicyId',
  'idempotencyKey',
  'payloadHash',
  'evidenceReferences',
  'createdAt',
  'manifestHash',
]);
const OBSERVATION_FIELDS = new Set([
  'schemaVersion',
  'approvalRequestId',
  'checkpointId',
  'missionId',
  'operationId',
  'action',
  'stepId',
  'repositoryId',
  'expectedHead',
  'approvalPolicyId',
  'status',
  'approverId',
  'note',
  'evidenceReferences',
  'checkpointManifestHash',
  'observedAt',
  'observationHash',
]);
/** Permitted but not required; absence is the "no temporal bound" contract. */
const OBSERVATION_OPTIONAL_FIELDS = new Set(['approvalExpiresAt', 'authenticity']);
const EVIDENCE_FIELDS = new Set([
  'schemaVersion',
  'event',
  'code',
  'missionId',
  'operationId',
  'action',
  'stepId',
  'checkpointId',
  'approvalRequestId',
  'repositoryId',
  'expectedHead',
  'observedHead',
  'trackedDirty',
  'untrackedDirty',
  'manifestHash',
  'observationHash',
  'approvalAuthorityBindingHash',
  'evidenceReferences',
  'evidenceHash',
]);
const EVIDENCE_REFERENCE_FIELDS = new Set(['evidenceId', 'kind', 'sha256']);

const EVIDENCE_EVENTS = new Set<RuntimeApprovalAuthorityEvidenceEvent>([
  'checkpoint_persisted',
  'approval_observed',
  'authority_accepted',
  'authority_refused',
]);
const REFUSAL_CODES = new Set<RuntimeApprovalAuthorityRefusalCode>([
  'APPROVAL_CHECKPOINT_MISSING',
  'APPROVAL_OBSERVATION_MISSING',
  'APPROVAL_REJECTED',
  'APPROVAL_EXPIRED',
  'APPROVAL_REQUEST_MISMATCH',
  'APPROVAL_MISSION_MISMATCH',
  'APPROVAL_OPERATION_STEP_MISMATCH',
  'APPROVAL_CHECKPOINT_MISMATCH',
  'APPROVAL_REPOSITORY_MISMATCH',
  'APPROVAL_POLICY_MISMATCH',
  'APPROVAL_EXPECTED_HEAD_MISMATCH',
  'APPROVAL_REPOSITORY_HEAD_UNAVAILABLE',
  'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
  'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
  'APPROVAL_REPOSITORY_TRACKED_DIRTY',
  'APPROVAL_REPOSITORY_UNTRACKED_CONFLICT',
  'APPROVAL_MANIFEST_HASH_MISMATCH',
  'APPROVAL_OBSERVATION_HASH_MISMATCH',
  'APPROVAL_AUTHORITY_BINDING_MISMATCH',
  'APPROVAL_AUTHENTICITY_MISSING',
  'APPROVAL_AUTHENTICITY_MALFORMED',
  'APPROVAL_AUTHENTICITY_SCHEME_UNSUPPORTED',
  'APPROVAL_AUTHENTICITY_ISSUER_UNKNOWN',
  'APPROVAL_AUTHENTICITY_KEY_UNKNOWN',
  'APPROVAL_AUTHENTICITY_ISSUER_SCOPE_MISMATCH',
  'APPROVAL_AUTHENTICITY_VERIFICATION_FAILED',
  'APPROVAL_AUTHENTICITY_CONFIGURATION_UNAVAILABLE',
  'APPROVAL_AUTHENTICITY_CONFIGURATION_INVALID',
  'APPROVAL_UNSUPPORTED_SCHEMA',
  'APPROVAL_NON_DURABLE_EXECUTION',
  'APPROVAL_NON_CLAIM_STORE',
  'APPROVAL_IDEMPOTENCY_KEY_MISSING',
  'APPROVAL_IMMUTABLE_PUBLICATION_CONFLICT',
  'APPROVAL_CLAIM_OWNERSHIP_LOST',
]);

function addIssue(
  issues: ApprovalAuthorityValidationIssue[],
  code: ApprovalAuthorityErrorCode,
  field: string,
  message: string,
): void {
  issues.push({ code, field, message });
}

function throwIssues(issues: ApprovalAuthorityValidationIssue[]): void {
  if (issues.length === 0) return;
  const first = issues[0];
  if (first === undefined) return;
  throw new ApprovalCheckpointAuthorityError(
    first.code,
    issues.map((issue) => `${issue.field}: ${issue.message}`).join('; '),
    first.field,
    issues,
  );
}

function snapshotDataRecord(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    addIssue(issues, 'APPROVAL_INVALID_TYPE', field, 'Value must be a plain data object.');
    return null;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    addIssue(issues, 'APPROVAL_INVALID_TYPE', field, 'Value must have a plain object prototype.');
    return null;
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== 'string')) {
    addIssue(issues, 'APPROVAL_UNKNOWN_FIELD', field, 'Symbol properties are not supported.');
    return null;
  }
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of ownKeys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      addIssue(issues, 'APPROVAL_INVALID_TYPE', `${field}.${key}`, 'Fields must be enumerable data properties.');
      continue;
    }
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

function validateExactFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
  optional: ReadonlySet<string> = new Set(),
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key) && !optional.has(key)) {
      addIssue(issues, 'APPROVAL_UNKNOWN_FIELD', `${field}.${key}`, 'Unknown field is not permitted.');
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(record, key)) {
      addIssue(issues, 'APPROVAL_MISSING_FIELD', `${field}.${key}`, 'Required field is missing.');
    }
  }
}

function requireBoundedString(
  value: unknown,
  field: string,
  maxLength: number,
  issues: ApprovalAuthorityValidationIssue[],
  allowEmpty = false,
): value is string {
  if (typeof value !== 'string') {
    addIssue(issues, 'APPROVAL_INVALID_TYPE', field, 'Value must be a string.');
    return false;
  }
  if ((!allowEmpty && value.length === 0) || value.length > maxLength) {
    addIssue(issues, 'APPROVAL_FIELD_TOO_LARGE', field, `Value must contain 1 to ${maxLength} characters.`);
    return false;
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', field, 'Control characters are not permitted.');
    return false;
  }
  return true;
}

function requireIdentifier(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
  maxLength: number = APPROVAL_AUTHORITY_LIMITS.identifier,
): value is string {
  if (!requireBoundedString(value, field, maxLength, issues)) return false;
  if (value.trim() !== value || !IDENTIFIER_PATTERN.test(value)) {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', field, 'Value must be a canonical opaque identifier.');
    return false;
  }
  return true;
}

function requireSha256(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
  mismatchCode: ApprovalAuthorityErrorCode = 'APPROVAL_INVALID_HASH',
): value is string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    addIssue(issues, mismatchCode, field, 'Value must be lowercase SHA-256 hex.');
    return false;
  }
  return true;
}

function requireGitObjectId(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): value is string {
  if (typeof value !== 'string' || !GIT_OBJECT_ID_PATTERN.test(value)) {
    addIssue(issues, 'APPROVAL_INVALID_HASH', field, 'Value must be a full lowercase 40- or 64-hex Git object id.');
    return false;
  }
  return true;
}

function requireCanonicalTimestamp(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): value is string {
  if (typeof value !== 'string' || !UTC_MILLIS_PATTERN.test(value)) {
    addIssue(issues, 'APPROVAL_INVALID_TIMESTAMP', field, 'Value must be canonical UTC with millisecond precision.');
    return false;
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) {
    addIssue(issues, 'APPROVAL_INVALID_TIMESTAMP', field, 'Value must identify a real canonical UTC instant.');
    return false;
  }
  return true;
}

function requireCanonicalRepositoryRoot(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): value is string {
  if (!requireBoundedString(value, field, APPROVAL_AUTHORITY_LIMITS.repositoryRoot, issues)) return false;
  if (WINDOWS_DEVICE_PATH_PATTERN.test(value)) {
    addIssue(issues, 'APPROVAL_UNSAFE_REPOSITORY_ROOT', field, 'Device namespace paths are not permitted.');
    return false;
  }
  const nativeAbsolute = isAbsolute(value);
  // win32.isAbsolute also accepts /tmp/repo. Use native rules for native
  // roots and keep Windows validation for drive and UNC paths on POSIX.
  const windowsAbsolute = win32.isAbsolute(value) && (process.platform === 'win32' || !nativeAbsolute);
  if (!windowsAbsolute && !nativeAbsolute) {
    addIssue(issues, 'APPROVAL_INVALID_PATH', field, 'Repository root must be absolute.');
    return false;
  }
  const flavor = windowsAbsolute ? win32 : { normalize, parse };
  const normalized = flavor.normalize(value);
  if (normalized !== value) {
    addIssue(issues, 'APPROVAL_INVALID_PATH', field, 'Repository root must already be normalized.');
    return false;
  }
  const root = flavor.parse(value).root;
  if (root === value) {
    addIssue(issues, 'APPROVAL_UNSAFE_REPOSITORY_ROOT', field, 'Filesystem roots cannot be repository authority roots.');
    return false;
  }
  if (windowsAbsolute && value.slice(2).includes(':')) {
    addIssue(issues, 'APPROVAL_UNSAFE_REPOSITORY_ROOT', field, 'Alternate data stream syntax is not permitted.');
    return false;
  }
  return true;
}

function compareEvidenceReferences(
  left: RuntimeApprovalEvidenceReference,
  right: RuntimeApprovalEvidenceReference,
): number {
  if (left.evidenceId !== right.evidenceId) return left.evidenceId < right.evidenceId ? -1 : 1;
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  return left.sha256 < right.sha256 ? -1 : left.sha256 > right.sha256 ? 1 : 0;
}

function parseEvidenceReferences(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
  requireCanonicalOrder: boolean,
): readonly RuntimeApprovalEvidenceReference[] {
  if (!Array.isArray(value)) {
    addIssue(issues, 'APPROVAL_INVALID_TYPE', field, 'Evidence references must be an array.');
    return [];
  }
  if (value.length > APPROVAL_AUTHORITY_LIMITS.evidenceReferences) {
    addIssue(
      issues,
      'APPROVAL_INVALID_EVIDENCE_REFERENCE',
      field,
      `At most ${APPROVAL_AUTHORITY_LIMITS.evidenceReferences} evidence references are permitted.`,
    );
  }
  const parsed: RuntimeApprovalEvidenceReference[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const itemField = `${field}[${index}]`;
    const record = snapshotDataRecord(value[index], itemField, issues);
    if (record === null) continue;
    validateExactFields(record, EVIDENCE_REFERENCE_FIELDS, itemField, issues);
    const idValid = requireIdentifier(record.evidenceId, `${itemField}.evidenceId`, issues);
    const kindValid = requireIdentifier(record.kind, `${itemField}.kind`, issues, 64);
    const hashValid = requireSha256(record.sha256, `${itemField}.sha256`, issues);
    if (!idValid || !kindValid || !hashValid) continue;
    if (seenIds.has(record.evidenceId as string)) {
      addIssue(
        issues,
        'APPROVAL_INVALID_EVIDENCE_REFERENCE',
        `${itemField}.evidenceId`,
        'Evidence identifiers must be unique within a record.',
      );
      continue;
    }
    seenIds.add(record.evidenceId as string);
    parsed.push(Object.freeze({
      evidenceId: record.evidenceId as string,
      kind: record.kind as string,
      sha256: record.sha256 as string,
    }));
  }
  const sorted = [...parsed].sort(compareEvidenceReferences);
  if (requireCanonicalOrder && parsed.some((item, index) => item !== sorted[index])) {
    addIssue(
      issues,
      'APPROVAL_INVALID_EVIDENCE_REFERENCE',
      field,
      'Evidence references must be sorted canonically by evidenceId, kind, and sha256.',
    );
  }
  return Object.freeze(sorted);
}

export function normalizeRuntimeApprovalEvidenceReferences(
  value: unknown,
): readonly RuntimeApprovalEvidenceReference[] {
  const issues: ApprovalAuthorityValidationIssue[] = [];
  const references = parseEvidenceReferences(value, 'evidenceReferences', issues, false);
  throwIssues(issues);
  return references;
}

/** Compact recursive key-sort JSON. Object order is ignored; array order is preserved. */
export function canonicalizeApprovalAuthorityJson(value: ApprovalAuthorityJsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeApprovalAuthorityJson(item)).join(',')}]`;
  }
  return `{${Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeApprovalAuthorityJson(item)}`)
    .join(',')}}`;
}

function domainHash(domain: string, value: ApprovalAuthorityJsonValue): string {
  return createHash('sha256')
    .update(`${domain}\n${canonicalizeApprovalAuthorityJson(value)}`, 'utf8')
    .digest('hex');
}

function ensureRecordSize(value: ApprovalAuthorityJsonValue): void {
  if (Buffer.byteLength(canonicalizeApprovalAuthorityJson(value), 'utf8') > APPROVAL_AUTHORITY_LIMITS.recordBytes) {
    throw new ApprovalCheckpointAuthorityError(
      'APPROVAL_RECORD_OVERSIZED',
      `Approval authority record exceeds the ${APPROVAL_AUTHORITY_LIMITS.recordBytes}-byte bound.`,
    );
  }
}

function manifestHashMaterial(
  manifest: Omit<RuntimeApprovalCheckpointManifest, 'manifestHash'>,
): ApprovalAuthorityJsonValue {
  return manifest as unknown as ApprovalAuthorityJsonValue;
}

function observationHashMaterial(
  observation: Omit<RuntimeApprovalObservation, 'observationHash'>,
): ApprovalAuthorityJsonValue {
  return observation as unknown as ApprovalAuthorityJsonValue;
}

function evidenceHashMaterial(
  evidence: Omit<RuntimeApprovalAuthorityEvidence, 'evidenceHash'>,
): ApprovalAuthorityJsonValue {
  return evidence as unknown as ApprovalAuthorityJsonValue;
}

function freezeManifest(manifest: RuntimeApprovalCheckpointManifest): RuntimeApprovalCheckpointManifest {
  Object.freeze(manifest.evidenceReferences);
  return Object.freeze(manifest);
}

function parseManifest(value: unknown, verifyHash: boolean): RuntimeApprovalCheckpointManifest {
  const issues: ApprovalAuthorityValidationIssue[] = [];
  const record = snapshotDataRecord(value, '$', issues);
  if (record === null) {
    throwIssues(issues);
    throw new ApprovalCheckpointAuthorityError('APPROVAL_INVALID_TYPE', 'Manifest must be a data object.');
  }
  validateExactFields(record, MANIFEST_FIELDS, '$', issues);
  if (record.schemaVersion !== APPROVAL_CHECKPOINT_MANIFEST_SCHEMA_VERSION) {
    addIssue(issues, 'APPROVAL_UNSUPPORTED_SCHEMA', 'schemaVersion', 'Checkpoint schema version is unsupported.');
  }
  requireIdentifier(record.missionId, 'missionId', issues);
  requireIdentifier(record.operationId, 'operationId', issues);
  requireIdentifier(record.action, 'action', issues);
  requireIdentifier(record.stepId, 'stepId', issues);
  requireIdentifier(record.checkpointId, 'checkpointId', issues);
  requireSha256(record.repositoryId, 'repositoryId', issues);
  requireCanonicalRepositoryRoot(record.repositoryRoot, 'repositoryRoot', issues);
  requireGitObjectId(record.expectedHead, 'expectedHead', issues);
  if (record.cleanStatePolicy !== APPROVAL_CLEAN_STATE_POLICY) {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', 'cleanStatePolicy', 'Clean-state policy is unsupported.');
  }
  requireIdentifier(record.approvalRequestId, 'approvalRequestId', issues);
  requireIdentifier(record.approvalPolicyId, 'approvalPolicyId', issues);
  requireBoundedString(record.idempotencyKey, 'idempotencyKey', APPROVAL_AUTHORITY_LIMITS.idempotencyKey, issues);
  requireSha256(record.payloadHash, 'payloadHash', issues);
  const references = parseEvidenceReferences(record.evidenceReferences, 'evidenceReferences', issues, true);
  requireCanonicalTimestamp(record.createdAt, 'createdAt', issues);
  requireSha256(
    record.manifestHash,
    'manifestHash',
    issues,
    verifyHash ? 'APPROVAL_MANIFEST_HASH_MISMATCH' : 'APPROVAL_INVALID_HASH',
  );
  throwIssues(issues);

  const manifestWithoutHash: Omit<RuntimeApprovalCheckpointManifest, 'manifestHash'> = {
    schemaVersion: APPROVAL_CHECKPOINT_MANIFEST_SCHEMA_VERSION,
    missionId: record.missionId as string,
    operationId: record.operationId as string,
    action: record.action as string,
    stepId: record.stepId as string,
    checkpointId: record.checkpointId as string,
    repositoryId: record.repositoryId as string,
    repositoryRoot: record.repositoryRoot as string,
    expectedHead: record.expectedHead as string,
    cleanStatePolicy: APPROVAL_CLEAN_STATE_POLICY,
    approvalRequestId: record.approvalRequestId as string,
    approvalPolicyId: record.approvalPolicyId as string,
    idempotencyKey: record.idempotencyKey as string,
    payloadHash: record.payloadHash as string,
    evidenceReferences: references,
    createdAt: record.createdAt as string,
  };
  const manifest: RuntimeApprovalCheckpointManifest = {
    ...manifestWithoutHash,
    manifestHash: record.manifestHash as string,
  };
  if (verifyHash) {
    const expected = domainHash(APPROVAL_CHECKPOINT_MANIFEST_HASH_DOMAIN, manifestHashMaterial(manifestWithoutHash));
    if (manifest.manifestHash !== expected) {
      throw new ApprovalCheckpointAuthorityError(
        'APPROVAL_MANIFEST_HASH_MISMATCH',
        'Checkpoint manifest content does not match manifestHash.',
        'manifestHash',
      );
    }
  }
  ensureRecordSize(manifest as unknown as ApprovalAuthorityJsonValue);
  return freezeManifest(manifest);
}

export function decodeRuntimeApprovalCheckpointManifest(value: unknown): RuntimeApprovalCheckpointManifest {
  return parseManifest(value, true);
}

export function createRuntimeApprovalCheckpointManifest(
  draft: RuntimeApprovalCheckpointManifestDraft,
): RuntimeApprovalCheckpointManifest {
  const candidate = {
    ...draft,
    schemaVersion: APPROVAL_CHECKPOINT_MANIFEST_SCHEMA_VERSION,
    evidenceReferences: normalizeRuntimeApprovalEvidenceReferences(draft.evidenceReferences),
    manifestHash: ZERO_SHA256,
  };
  const normalized = parseManifest(candidate, false);
  const { manifestHash: _manifestHash, ...withoutHash } = normalized;
  return parseManifest({
    ...withoutHash,
    manifestHash: domainHash(APPROVAL_CHECKPOINT_MANIFEST_HASH_DOMAIN, manifestHashMaterial(withoutHash)),
  }, true);
}

function freezeObservation(observation: RuntimeApprovalObservation): RuntimeApprovalObservation {
  Object.freeze(observation.evidenceReferences);
  return Object.freeze(observation);
}

function parseObservation(value: unknown, verifyHash: boolean): RuntimeApprovalObservation {
  const issues: ApprovalAuthorityValidationIssue[] = [];
  const record = snapshotDataRecord(value, '$', issues);
  if (record === null) {
    throwIssues(issues);
    throw new ApprovalCheckpointAuthorityError('APPROVAL_INVALID_TYPE', 'Observation must be a data object.');
  }
  validateExactFields(record, OBSERVATION_FIELDS, '$', issues, OBSERVATION_OPTIONAL_FIELDS);
  if (record.schemaVersion !== APPROVAL_OBSERVATION_SCHEMA_VERSION) {
    addIssue(issues, 'APPROVAL_UNSUPPORTED_SCHEMA', 'schemaVersion', 'Observation schema version is unsupported.');
  }
  requireIdentifier(record.approvalRequestId, 'approvalRequestId', issues);
  requireIdentifier(record.checkpointId, 'checkpointId', issues);
  requireIdentifier(record.missionId, 'missionId', issues);
  requireIdentifier(record.operationId, 'operationId', issues);
  requireIdentifier(record.action, 'action', issues);
  requireIdentifier(record.stepId, 'stepId', issues);
  requireSha256(record.repositoryId, 'repositoryId', issues);
  requireGitObjectId(record.expectedHead, 'expectedHead', issues);
  requireIdentifier(record.approvalPolicyId, 'approvalPolicyId', issues);
  if (record.status !== 'approved' && record.status !== 'rejected') {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', 'status', 'Status must be approved or rejected.');
  }
  if (record.approverId !== null) requireIdentifier(record.approverId, 'approverId', issues);
  if (record.note !== null) {
    requireBoundedString(record.note, 'note', APPROVAL_AUTHORITY_LIMITS.note, issues, true);
  }
  const references = parseEvidenceReferences(record.evidenceReferences, 'evidenceReferences', issues, true);
  requireSha256(record.checkpointManifestHash, 'checkpointManifestHash', issues);
  const observedAtValid = requireCanonicalTimestamp(record.observedAt, 'observedAt', issues);
  // Mirrors validateTemporalAuthorizationV1: an expiry that is not strictly
  // later than the approval instant is a contract violation, never a live
  // approval that happens to be already expired.
  const expiryPresent = Object.hasOwn(record, 'approvalExpiresAt');
  const expiryValid = expiryPresent
    && requireCanonicalTimestamp(record.approvalExpiresAt, 'approvalExpiresAt', issues);
  if (expiryValid && observedAtValid
    && Date.parse(record.approvalExpiresAt as string) <= Date.parse(record.observedAt as string)) {
    addIssue(
      issues,
      'APPROVAL_INVALID_TIMESTAMP',
      'approvalExpiresAt',
      'approvalExpiresAt must be strictly later than observedAt.',
    );
  }
  requireSha256(
    record.observationHash,
    'observationHash',
    issues,
    verifyHash ? 'APPROVAL_OBSERVATION_HASH_MISMATCH' : 'APPROVAL_INVALID_HASH',
  );
  if (record.status === 'approved' && record.approverId === null) {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', 'approverId', 'Approved observations require an approverId.');
  }
  throwIssues(issues);

  const observationWithoutHash: Omit<RuntimeApprovalObservation, 'observationHash'> = {
    schemaVersion: APPROVAL_OBSERVATION_SCHEMA_VERSION,
    approvalRequestId: record.approvalRequestId as string,
    checkpointId: record.checkpointId as string,
    missionId: record.missionId as string,
    operationId: record.operationId as string,
    action: record.action as string,
    stepId: record.stepId as string,
    repositoryId: record.repositoryId as string,
    expectedHead: record.expectedHead as string,
    approvalPolicyId: record.approvalPolicyId as string,
    status: record.status as RuntimeApprovalObservationStatus,
    approverId: record.approverId as string | null,
    note: record.note as string | null,
    evidenceReferences: references,
    checkpointManifestHash: record.checkpointManifestHash as string,
    observedAt: record.observedAt as string,
    // Spread conditionally: an `undefined` value would still canonicalize as a
    // present key, which would change the hash material of an unbounded approval.
    ...(expiryPresent ? { approvalExpiresAt: record.approvalExpiresAt as string } : {}),
  };
  // `observationWithoutHash` is assembled field by field above, so the
  // authenticity block below is excluded from the hash material by
  // construction rather than by a filtering step that could be forgotten.
  let authenticity: RuntimeApprovalAuthenticity | undefined;
  if (Object.hasOwn(record, 'authenticity')) {
    const normalized = normalizeRuntimeApprovalAuthenticity(record.authenticity);
    if (normalized === null) {
      throw new ApprovalCheckpointAuthorityError(
        'APPROVAL_AUTHENTICITY_MALFORMED',
        'Approval observation authenticity block is malformed.',
        'authenticity',
      );
    }
    authenticity = normalized;
  }
  const observation: RuntimeApprovalObservation = {
    ...observationWithoutHash,
    observationHash: record.observationHash as string,
    ...(authenticity === undefined ? {} : { authenticity }),
  };
  if (verifyHash) {
    const expected = domainHash(APPROVAL_OBSERVATION_HASH_DOMAIN, observationHashMaterial(observationWithoutHash));
    if (observation.observationHash !== expected) {
      throw new ApprovalCheckpointAuthorityError(
        'APPROVAL_OBSERVATION_HASH_MISMATCH',
        'Approval observation content does not match observationHash.',
        'observationHash',
      );
    }
  }
  ensureRecordSize(observation as unknown as ApprovalAuthorityJsonValue);
  return freezeObservation(observation);
}

export function decodeRuntimeApprovalObservation(value: unknown): RuntimeApprovalObservation {
  return parseObservation(value, true);
}

export function createRuntimeApprovalObservation(
  draft: RuntimeApprovalObservationDraft,
): RuntimeApprovalObservation {
  // An explicitly `undefined` expiry means "unbounded" to a JS author, so drop
  // the key rather than fail it. Persisted JSON can never carry `undefined`, so
  // the decode path stays strict.
  // Authenticity is dropped too: creation produces the exact material that gets
  // signed, so attaching a signature is always a separate, explicit step.
  const { approvalExpiresAt, authenticity: _authenticity, ...draftWithoutExpiry } = draft;
  const candidate = {
    ...draftWithoutExpiry,
    ...(approvalExpiresAt === undefined ? {} : { approvalExpiresAt }),
    schemaVersion: APPROVAL_OBSERVATION_SCHEMA_VERSION,
    evidenceReferences: normalizeRuntimeApprovalEvidenceReferences(draft.evidenceReferences),
    observationHash: ZERO_SHA256,
  };
  const normalized = parseObservation(candidate, false);
  const { observationHash: _observationHash, ...withoutHash } = normalized;
  return parseObservation({
    ...withoutHash,
    observationHash: domainHash(APPROVAL_OBSERVATION_HASH_DOMAIN, observationHashMaterial(withoutHash)),
  }, true);
}

/**
 * Attaches issuer authenticity to an observation whose `observationHash` is
 * already fixed.
 *
 * The hash is deliberately left untouched: it is the exact value the signature
 * was taken over, so recomputing it here would invalidate every signature. The
 * result is re-decoded so a malformed block can never be attached.
 */
export function attachRuntimeApprovalAuthenticity(
  observationInput: RuntimeApprovalObservation,
  authenticity: RuntimeApprovalAuthenticity,
): RuntimeApprovalObservation {
  const observation = decodeRuntimeApprovalObservation(observationInput);
  return decodeRuntimeApprovalObservation({ ...observation, authenticity });
}

/**
 * The single approval-expiry decision. Every caller in the authority path must
 * use this function; there is deliberately no second expiry rule.
 *
 * Validity is the half-open interval `[observedAt, approvalExpiresAt)`: the
 * boundary instant is already expired. This is not a new convention — it is the
 * repository's existing rule, `evaluatedMs >= Date.parse(approvalExpiresAt)`
 * in `evaluateTemporalEligibilityV1` (`src/temporalAuthority.ts`), which
 * `tests/temporalAuthority.test.ts` pins as "an exact now >= boundary".
 *
 * An observation with no `approvalExpiresAt` carries no temporal bound and
 * never expires, matching that evaluator's treatment of an absent authorization.
 */
export function isRuntimeApprovalObservationExpired(
  observation: RuntimeApprovalObservation,
  evaluatedAtMs: number,
): boolean {
  if (observation.approvalExpiresAt === undefined) return false;
  return evaluatedAtMs >= Date.parse(observation.approvalExpiresAt);
}

function mismatch(code: ApprovalAuthorityErrorCode, field: string, message: string): never {
  throw new ApprovalCheckpointAuthorityError(code, message, field);
}

/** Validates the complete immutable tuple before a binding hash is accepted. */
export function assertRuntimeApprovalObservationMatchesManifest(
  manifestInput: RuntimeApprovalCheckpointManifest,
  observationInput: RuntimeApprovalObservation,
): void {
  const manifest = decodeRuntimeApprovalCheckpointManifest(manifestInput);
  const observation = decodeRuntimeApprovalObservation(observationInput);
  if (observation.approvalRequestId !== manifest.approvalRequestId) {
    mismatch('APPROVAL_REQUEST_MISMATCH', 'approvalRequestId', 'Approval request identity does not match the checkpoint.');
  }
  if (observation.missionId !== manifest.missionId) {
    mismatch('APPROVAL_MISSION_MISMATCH', 'missionId', 'Mission identity does not match the checkpoint.');
  }
  if (
    observation.operationId !== manifest.operationId
    || observation.action !== manifest.action
    || observation.stepId !== manifest.stepId
  ) {
    mismatch('APPROVAL_OPERATION_STEP_MISMATCH', 'operationId', 'Operation, action, or step does not match the checkpoint.');
  }
  if (observation.checkpointId !== manifest.checkpointId) {
    mismatch('APPROVAL_CHECKPOINT_MISMATCH', 'checkpointId', 'Checkpoint identity does not match.');
  }
  if (observation.repositoryId !== manifest.repositoryId) {
    mismatch('APPROVAL_REPOSITORY_MISMATCH', 'repositoryId', 'Repository identity does not match the checkpoint.');
  }
  if (observation.expectedHead !== manifest.expectedHead) {
    mismatch('APPROVAL_EXPECTED_HEAD_MISMATCH', 'expectedHead', 'Expected committed HEAD does not match the checkpoint.');
  }
  if (observation.approvalPolicyId !== manifest.approvalPolicyId) {
    mismatch('APPROVAL_POLICY_MISMATCH', 'approvalPolicyId', 'Approval policy identity does not match the checkpoint.');
  }
  if (observation.checkpointManifestHash !== manifest.manifestHash) {
    mismatch('APPROVAL_MANIFEST_HASH_MISMATCH', 'checkpointManifestHash', 'Observation does not bind the exact checkpoint manifest hash.');
  }
}

export function createApprovalAuthorityBindingHash(
  manifestInput: RuntimeApprovalCheckpointManifest,
  observationInput: RuntimeApprovalObservation,
): string {
  const manifest = decodeRuntimeApprovalCheckpointManifest(manifestInput);
  const observation = decodeRuntimeApprovalObservation(observationInput);
  assertRuntimeApprovalObservationMatchesManifest(manifest, observation);
  return domainHash(APPROVAL_AUTHORITY_BINDING_HASH_DOMAIN, {
    checkpointManifestHash: manifest.manifestHash,
    approvalObservationHash: observation.observationHash,
  });
}

function freezeEvidence(evidence: RuntimeApprovalAuthorityEvidence): RuntimeApprovalAuthorityEvidence {
  Object.freeze(evidence.evidenceReferences);
  return Object.freeze(evidence);
}

function requireNullableSha256(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): value is string | null {
  return value === null || requireSha256(value, field, issues);
}

function requireNullableGitObjectId(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): value is string | null {
  return value === null || requireGitObjectId(value, field, issues);
}

function requireNullableBoolean(
  value: unknown,
  field: string,
  issues: ApprovalAuthorityValidationIssue[],
): value is boolean | null {
  if (value === null || typeof value === 'boolean') return true;
  addIssue(issues, 'APPROVAL_INVALID_TYPE', field, 'Value must be boolean or null.');
  return false;
}

function validateEvidenceEventTuple(
  record: Record<string, unknown>,
  issues: ApprovalAuthorityValidationIssue[],
): void {
  const event = record.event;
  const code = record.code;
  const hasObservation = record.observationHash !== null;
  const hasBinding = record.approvalAuthorityBindingHash !== null;
  const hasInspection = record.observedHead !== null
    && typeof record.trackedDirty === 'boolean'
    && typeof record.untrackedDirty === 'boolean';
  const noInspection = record.observedHead === null
    && record.trackedDirty === null
    && record.untrackedDirty === null;

  if (event === 'checkpoint_persisted') {
    if (code !== 'APPROVAL_CHECKPOINT_PERSISTED' || hasObservation || hasBinding || !noInspection) {
      addIssue(issues, 'APPROVAL_INVALID_TYPE', 'event', 'checkpoint_persisted evidence has an invalid field tuple.');
    }
    return;
  }
  if (event === 'approval_observed') {
    if (code !== 'APPROVAL_OBSERVATION_PERSISTED' || !hasObservation || !hasBinding || !noInspection) {
      addIssue(issues, 'APPROVAL_INVALID_TYPE', 'event', 'approval_observed evidence has an invalid field tuple.');
    }
    return;
  }
  if (event === 'authority_accepted') {
    if (code !== 'APPROVAL_AUTHORITY_ACCEPTED' || !hasObservation || !hasBinding || !hasInspection) {
      addIssue(issues, 'APPROVAL_INVALID_TYPE', 'event', 'authority_accepted evidence has an invalid field tuple.');
    }
    if (record.trackedDirty !== false || record.untrackedDirty !== false) {
      addIssue(issues, 'APPROVAL_INVALID_TYPE', 'trackedDirty', 'Accepted authority requires a clean repository inspection.');
    }
    return;
  }
  if (event === 'authority_refused' && (typeof code !== 'string' || !REFUSAL_CODES.has(code as RuntimeApprovalAuthorityRefusalCode))) {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', 'code', 'authority_refused evidence requires a stable refusal code.');
  }
  if (event === 'authority_refused' && (!hasObservation || !hasBinding)) {
    addIssue(
      issues,
      'APPROVAL_INVALID_TYPE',
      'observationHash',
      'authority_refused evidence must bind the exact approval observation and authority hash.',
    );
  }
  if (event === 'authority_refused' && !(hasInspection || noInspection)) {
    addIssue(issues, 'APPROVAL_INVALID_TYPE', 'observedHead', 'Repository inspection fields must be all populated or all null.');
  }
  if (
    event === 'authority_refused'
    && (
      code === 'APPROVAL_REPOSITORY_MISMATCH'
      || code === 'APPROVAL_EXPECTED_HEAD_MISMATCH'
      || code === 'APPROVAL_REPOSITORY_TRACKED_DIRTY'
      || code === 'APPROVAL_REPOSITORY_UNTRACKED_CONFLICT'
    )
    && !hasInspection
  ) {
    addIssue(issues, 'APPROVAL_INVALID_TYPE', 'observedHead', 'This repository refusal requires complete inspection evidence.');
  }
}

function parseAuthorityEvidence(value: unknown, verifyHash: boolean): RuntimeApprovalAuthorityEvidence {
  const issues: ApprovalAuthorityValidationIssue[] = [];
  const record = snapshotDataRecord(value, '$', issues);
  if (record === null) {
    throwIssues(issues);
    throw new ApprovalCheckpointAuthorityError('APPROVAL_INVALID_TYPE', 'Evidence must be a data object.');
  }
  validateExactFields(record, EVIDENCE_FIELDS, '$', issues);
  if (record.schemaVersion !== APPROVAL_AUTHORITY_EVIDENCE_SCHEMA_VERSION) {
    addIssue(issues, 'APPROVAL_UNSUPPORTED_SCHEMA', 'schemaVersion', 'Evidence schema version is unsupported.');
  }
  if (typeof record.event !== 'string' || !EVIDENCE_EVENTS.has(record.event as RuntimeApprovalAuthorityEvidenceEvent)) {
    addIssue(issues, 'APPROVAL_INVALID_IDENTIFIER', 'event', 'Authority evidence event is unsupported.');
  }
  requireIdentifier(record.code, 'code', issues);
  requireIdentifier(record.missionId, 'missionId', issues);
  requireIdentifier(record.operationId, 'operationId', issues);
  requireIdentifier(record.action, 'action', issues);
  requireIdentifier(record.stepId, 'stepId', issues);
  requireIdentifier(record.checkpointId, 'checkpointId', issues);
  requireIdentifier(record.approvalRequestId, 'approvalRequestId', issues);
  requireSha256(record.repositoryId, 'repositoryId', issues);
  requireGitObjectId(record.expectedHead, 'expectedHead', issues);
  requireNullableGitObjectId(record.observedHead, 'observedHead', issues);
  requireNullableBoolean(record.trackedDirty, 'trackedDirty', issues);
  requireNullableBoolean(record.untrackedDirty, 'untrackedDirty', issues);
  requireSha256(record.manifestHash, 'manifestHash', issues);
  requireNullableSha256(record.observationHash, 'observationHash', issues);
  requireNullableSha256(record.approvalAuthorityBindingHash, 'approvalAuthorityBindingHash', issues);
  const references = parseEvidenceReferences(record.evidenceReferences, 'evidenceReferences', issues, true);
  requireSha256(
    record.evidenceHash,
    'evidenceHash',
    issues,
    verifyHash ? 'APPROVAL_EVIDENCE_HASH_MISMATCH' : 'APPROVAL_INVALID_HASH',
  );
  validateEvidenceEventTuple(record, issues);
  throwIssues(issues);

  const evidenceWithoutHash: Omit<RuntimeApprovalAuthorityEvidence, 'evidenceHash'> = {
    schemaVersion: APPROVAL_AUTHORITY_EVIDENCE_SCHEMA_VERSION,
    event: record.event as RuntimeApprovalAuthorityEvidenceEvent,
    code: record.code as RuntimeApprovalAuthorityEvidenceCode,
    missionId: record.missionId as string,
    operationId: record.operationId as string,
    action: record.action as string,
    stepId: record.stepId as string,
    checkpointId: record.checkpointId as string,
    approvalRequestId: record.approvalRequestId as string,
    repositoryId: record.repositoryId as string,
    expectedHead: record.expectedHead as string,
    observedHead: record.observedHead as string | null,
    trackedDirty: record.trackedDirty as boolean | null,
    untrackedDirty: record.untrackedDirty as boolean | null,
    manifestHash: record.manifestHash as string,
    observationHash: record.observationHash as string | null,
    approvalAuthorityBindingHash: record.approvalAuthorityBindingHash as string | null,
    evidenceReferences: references,
  };
  const evidence: RuntimeApprovalAuthorityEvidence = {
    ...evidenceWithoutHash,
    evidenceHash: record.evidenceHash as string,
  };
  if (verifyHash) {
    const expected = domainHash(APPROVAL_AUTHORITY_EVIDENCE_HASH_DOMAIN, evidenceHashMaterial(evidenceWithoutHash));
    if (evidence.evidenceHash !== expected) {
      throw new ApprovalCheckpointAuthorityError(
        'APPROVAL_EVIDENCE_HASH_MISMATCH',
        'Authority evidence content does not match evidenceHash.',
        'evidenceHash',
      );
    }
  }
  ensureRecordSize(evidence as unknown as ApprovalAuthorityJsonValue);
  return freezeEvidence(evidence);
}

export function decodeRuntimeApprovalAuthorityEvidence(value: unknown): RuntimeApprovalAuthorityEvidence {
  return parseAuthorityEvidence(value, true);
}

export function createRuntimeApprovalAuthorityEvidence(
  draft: RuntimeApprovalAuthorityEvidenceDraft,
): RuntimeApprovalAuthorityEvidence {
  const candidate = {
    ...draft,
    schemaVersion: APPROVAL_AUTHORITY_EVIDENCE_SCHEMA_VERSION,
    evidenceReferences: normalizeRuntimeApprovalEvidenceReferences(draft.evidenceReferences),
    evidenceHash: ZERO_SHA256,
  };
  const normalized = parseAuthorityEvidence(candidate, false);
  const { evidenceHash: _evidenceHash, ...withoutHash } = normalized;
  return parseAuthorityEvidence({
    ...withoutHash,
    evidenceHash: domainHash(APPROVAL_AUTHORITY_EVIDENCE_HASH_DOMAIN, evidenceHashMaterial(withoutHash)),
  }, true);
}

function stableInspectorFailure(
  code: ApprovalAuthorityErrorCode,
  message: string,
): ApprovalCheckpointAuthorityError {
  return new ApprovalCheckpointAuthorityError(code, message, 'repositoryRoot');
}

function verifiedGitExecutable(): string {
  if (PINNED_GIT_EXECUTABLE === null) {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'A trusted Git executable was not available at approval inspector bootstrap.',
    );
  }
  try {
    const stat = lstatSync(PINNED_GIT_EXECUTABLE.path, { bigint: true });
    if (
      !stat.isFile()
      || stat.dev !== PINNED_GIT_EXECUTABLE.device
      || stat.ino !== PINNED_GIT_EXECUTABLE.inode
      || stat.size !== PINNED_GIT_EXECUTABLE.size
      || stat.mtimeNs !== PINNED_GIT_EXECUTABLE.modifiedNanoseconds
    ) {
      throw new Error('Git executable identity changed');
    }
  } catch {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'The approval inspector Git executable identity changed after bootstrap.',
    );
  }
  return PINNED_GIT_EXECUTABLE.path;
}

function sameCanonicalPath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLocaleLowerCase('en-US') === right.toLocaleLowerCase('en-US')
    : left === right;
}

function sameOrDescendantPath(candidate: string, root: string): boolean {
  const comparableCandidate = process.platform === 'win32'
    ? candidate.toLocaleLowerCase('en-US')
    : candidate;
  const comparableRoot = process.platform === 'win32'
    ? root.toLocaleLowerCase('en-US')
    : root;
  return comparableCandidate === comparableRoot
    || comparableCandidate.startsWith(comparableRoot.endsWith(sep) ? comparableRoot : `${comparableRoot}${sep}`);
}

function verifiedTemporaryDirectory(protectedRoots: readonly string[]): string {
  if (PINNED_TEMPORARY_DIRECTORY === null) {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Trusted temporary inspection storage was not available at bootstrap.',
    );
  }
  try {
    const stat = lstatSync(PINNED_TEMPORARY_DIRECTORY.path, { bigint: true });
    if (
      !stat.isDirectory()
      || stat.isSymbolicLink()
      || stat.dev !== PINNED_TEMPORARY_DIRECTORY.device
      || stat.ino !== PINNED_TEMPORARY_DIRECTORY.inode
    ) throw new Error('temporary directory identity changed');
  } catch {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Trusted temporary inspection storage changed after bootstrap.',
    );
  }
  if (protectedRoots.some((root) => sameOrDescendantPath(PINNED_TEMPORARY_DIRECTORY.path, root))) {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Trusted temporary inspection storage overlaps protected repository state.',
    );
  }
  return PINNED_TEMPORARY_DIRECTORY.path;
}

function assertNoLinkedPathComponents(repositoryRoot: string): void {
  let cursor = repositoryRoot;
  const filesystemRoot = parse(repositoryRoot).root;
  while (!sameCanonicalPath(cursor, filesystemRoot)) {
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      throw stableInspectorFailure('APPROVAL_UNSAFE_REPOSITORY_ROOT', 'Repository root cannot be inspected safely.');
    }
    if (stat.isSymbolicLink()) {
      throw stableInspectorFailure('APPROVAL_UNSAFE_REPOSITORY_ROOT', 'Repository root contains a linked path component.');
    }
    const parent = dirname(cursor);
    if (sameCanonicalPath(parent, cursor)) break;
    cursor = parent;
  }
}

function runReadOnlyGit(
  repositoryRoot: string,
  args: readonly string[],
  code: ApprovalAuthorityErrorCode,
  message: string,
  options: {
    readonly input?: string;
    readonly temporaryIndexPath?: string;
    readonly trustedHooksPath?: string;
    readonly acceptedExitStatuses?: readonly number[];
  } = {},
): string {
  const gitExecutable = verifiedGitExecutable();
  const gitEnvironment: NodeJS.ProcessEnv = { ...process.env };
  // Git's inherited environment can replace the repository, worktree, index,
  // object database, or config source even when `-C` names the right path.
  // None of those caller-controlled process overrides may participate in an
  // approval authority decision.
  for (const key of Object.keys(gitEnvironment)) {
    const normalizedKey = key.toUpperCase();
    if (
      normalizedKey.startsWith('GIT_')
      || normalizedKey === 'PATH'
      || normalizedKey === 'PATHEXT'
    ) delete gitEnvironment[key];
  }
  gitEnvironment.PATH = TRUSTED_GIT_SEARCH_PATH;
  if (TRUSTED_GIT_PATHEXT.length > 0) gitEnvironment.PATHEXT = TRUSTED_GIT_PATHEXT;
  gitEnvironment.GIT_OPTIONAL_LOCKS = '0';
  gitEnvironment.GIT_TERMINAL_PROMPT = '0';
  gitEnvironment.GIT_NO_LAZY_FETCH = '1';
  gitEnvironment.GIT_NO_REPLACE_OBJECTS = '1';
  gitEnvironment.LC_ALL = 'C';
  gitEnvironment.LANG = 'C';
  if (options.temporaryIndexPath !== undefined) {
    gitEnvironment.GIT_INDEX_FILE = options.temporaryIndexPath;
  }
  const outcome = spawnSync(
    gitExecutable,
    [
      '--no-optional-locks',
      '--no-replace-objects',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'core.splitIndex=false',
      ...(options.trustedHooksPath === undefined
        ? []
        : ['-c', `core.hooksPath=${options.trustedHooksPath}`]),
      '-C',
      repositoryRoot,
      ...args,
    ],
    {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: APPROVAL_AUTHORITY_LIMITS.gitOutputBytes,
      env: gitEnvironment,
      input: options.input,
    },
  );
  const acceptedExitStatuses = options.acceptedExitStatuses ?? [0];
  if (
    outcome.error !== undefined
    || outcome.status === null
    || !acceptedExitStatuses.includes(outcome.status)
    || outcome.signal !== null
  ) {
    throw stableInspectorFailure(code, message);
  }
  return outcome.stdout;
}

function removeTemporaryIndex(directory: string, indexPath: string, hooksPath: string): void {
  for (const path of [indexPath, `${indexPath}.lock`]) {
    try {
      unlinkSync(path);
    } catch {
      // The path was never created or Git already cleaned its own lock file.
    }
  }
  try {
    rmdirSync(hooksPath);
  } catch {
    // The trusted hooks directory is expected to stay empty. Cleanup failure is
    // inert and outside the inspected repository.
  }
  try {
    rmdirSync(directory);
  } catch {
    // A failed inspection may leave an inert temp directory, never repository state.
  }
}

/** Refuses repository features whose independently mutable state is out of P0 scope. */
function assertSupportedRepositoryShape(repositoryRoot: string): void {
  const replaceRefs = runReadOnlyGit(
    repositoryRoot,
    ['for-each-ref', '--format=%(refname)', 'refs/replace/'],
    'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
    'Repository replacement-ref state is unavailable.',
  );
  if (replaceRefs.length > 0) {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Repository replacement refs are unsupported for approval authority inspection.',
    );
  }

  const headTree = runReadOnlyGit(
    repositoryRoot,
    ['ls-tree', '-r', '-z', 'HEAD'],
    'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
    'Repository HEAD tree is unavailable.',
  );
  if (headTree.split('\0').some((record) => record.startsWith('160000 '))) {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Git submodules are unsupported for strict approval clean-state inspection.',
    );
  }
}

/** Refuses before Git can invoke any repository-selected clean-filter process. */
function assertNoExternalCleanFilters(
  repositoryRoot: string,
  options: {
    readonly cached?: boolean;
    readonly temporaryIndexPath?: string;
    readonly trustedHooksPath?: string;
  } = {},
): void {
  const trackedPaths = runReadOnlyGit(
    repositoryRoot,
    ['ls-tree', '-r', '-z', '--name-only', 'HEAD'],
    'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
    'Repository tracked paths are unavailable.',
  );
  if (trackedPaths.length === 0) return;
  const attributes = runReadOnlyGit(
    repositoryRoot,
    ['check-attr', '-z', ...(options.cached ? ['--cached'] : []), '--stdin', 'filter'],
    'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
    'Repository clean-filter attributes are unavailable.',
    {
      input: trackedPaths,
      temporaryIndexPath: options.temporaryIndexPath,
      trustedHooksPath: options.trustedHooksPath,
    },
  ).split('\0');
  const attributeValues: string[] = [];
  for (let index = 0; index + 2 < attributes.length; index += 3) {
    const value = attributes[index + 2];
    if (value !== undefined) attributeValues.push(value);
    if (value !== undefined && value !== 'unspecified' && value !== 'unset') {
      throw stableInspectorFailure(
        'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
        'Repository clean state requires an external clean filter and cannot be inspected safely.',
      );
    }
  }
  if (attributeValues.some((value) => value === 'unspecified' || value === 'unset')) {
    const ambiguousDrivers = runReadOnlyGit(
      repositoryRoot,
      ['config', '--null', '--get-regexp', '^filter\\.(unspecified|unset)\\.(clean|process)$'],
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Repository clean-filter configuration is unavailable.',
      { acceptedExitStatuses: [0, 1] },
    );
    if (ambiguousDrivers.length > 0) {
      throw stableInspectorFailure(
        'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
        'Repository filter configuration collides with an ambiguous Git attribute sentinel.',
      );
    }
  }
}

/**
 * Compares the real index with HEAD, then compares the worktree with a fresh
 * HEAD-only index outside the repository. The fresh index has no inherited
 * assume-unchanged, skip-worktree, or cached stat metadata to hide content.
 */
function inspectExactCleanState(
  repositoryRoot: string,
  protectedRoots: readonly string[],
): { trackedDirty: boolean; untrackedDirty: boolean } {
  const staged = runReadOnlyGit(
    repositoryRoot,
    [
      'diff',
      '--cached',
      '--ita-visible-in-index',
      '--name-only',
      '-z',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      'HEAD',
      '--',
    ],
    'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
    'Repository index state is unavailable.',
  );
  assertNoExternalCleanFilters(repositoryRoot);
  assertSupportedRepositoryShape(repositoryRoot);

  let temporaryDirectory: string;
  try {
    temporaryDirectory = mkdtempSync(join(
      verifiedTemporaryDirectory(protectedRoots),
      'chanter-approval-index-',
    ));
  } catch {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Temporary exact clean-state inspection storage is unavailable.',
    );
  }
  const temporaryIndexPath = join(temporaryDirectory, 'head.index');
  const trustedHooksPath = join(temporaryDirectory, 'hooks');
  try {
    try {
      mkdirSync(trustedHooksPath, { mode: 0o700 });
    } catch {
      throw stableInspectorFailure(
        'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
        'Trusted hook-free inspection storage is unavailable.',
      );
    }
    runReadOnlyGit(
      repositoryRoot,
      ['read-tree', 'HEAD'],
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Repository HEAD cannot be loaded for exact clean-state inspection.',
      { temporaryIndexPath, trustedHooksPath },
    );
    // The status command below reads HEAD attributes from the temporary index
    // when a worktree attribute file is deleted or overridden. Preflight that
    // exact source as well as the real worktree/index view checked above.
    assertNoExternalCleanFilters(repositoryRoot, {
      cached: true,
      temporaryIndexPath,
      trustedHooksPath,
    });
    const worktreeStatus = runReadOnlyGit(
      repositoryRoot,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignored=matching',
        '--ignore-submodules=none',
      ],
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Repository clean state is unavailable.',
      { temporaryIndexPath, trustedHooksPath },
    );
    const worktree = parsePorcelainStatus(worktreeStatus);
    return {
      trackedDirty: staged.length > 0 || worktree.trackedDirty,
      untrackedDirty: worktree.untrackedDirty,
    };
  } finally {
    removeTemporaryIndex(temporaryDirectory, temporaryIndexPath, trustedHooksPath);
  }
}

function canonicalExistingDirectory(
  value: string,
  code: ApprovalAuthorityErrorCode,
  message: string,
): string {
  let realPath: string;
  try {
    const stat = lstatSync(value);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe directory');
    realPath = realpathSync.native(value);
  } catch {
    throw stableInspectorFailure(code, message);
  }
  return realPath;
}

function parsePorcelainStatus(output: string): { trackedDirty: boolean; untrackedDirty: boolean } {
  const records = output.split('\0');
  let trackedDirty = false;
  let untrackedDirty = false;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined || record.length === 0) continue;
    const status = record.slice(0, 2);
    if (status === '??' || status === '!!') {
      untrackedDirty = true;
      continue;
    }
    trackedDirty = true;
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  return { trackedDirty, untrackedDirty };
}

/**
 * Synchronously inspects one exact checkout without shell interpolation or Git
 * mutation. The decision point caller compares every returned field to the
 * persisted checkpoint immediately before adapter_started.
 */
export function inspectRuntimeApprovalRepository(repositoryRootInput: string): RuntimeApprovalRepositoryInspection {
  const issues: ApprovalAuthorityValidationIssue[] = [];
  if (!requireCanonicalRepositoryRoot(repositoryRootInput, 'repositoryRoot', issues)) {
    throwIssues(issues);
  }
  const requestedRoot = repositoryRootInput;
  assertNoLinkedPathComponents(requestedRoot);
  const canonicalRoot = canonicalExistingDirectory(
    requestedRoot,
    'APPROVAL_UNSAFE_REPOSITORY_ROOT',
    'Repository root is unavailable or unsafe.',
  );
  if (!sameCanonicalPath(requestedRoot, canonicalRoot)) {
    throw stableInspectorFailure('APPROVAL_UNSAFE_REPOSITORY_ROOT', 'Repository root resolves through a substituted path.');
  }

  const reportedTopLevel = runReadOnlyGit(
    canonicalRoot,
    ['rev-parse', '--show-toplevel'],
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository identity is unavailable.',
  ).trim();
  const canonicalTopLevel = canonicalExistingDirectory(
    reportedTopLevel,
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository identity is unavailable.',
  );
  if (!sameCanonicalPath(canonicalRoot, canonicalTopLevel)) {
    throw stableInspectorFailure('APPROVAL_REPOSITORY_MISMATCH', 'Repository root is not the exact Git worktree root.');
  }

  const head = runReadOnlyGit(
    canonicalRoot,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    'APPROVAL_REPOSITORY_HEAD_UNAVAILABLE',
    'Repository committed HEAD is unavailable.',
  ).trim();
  if (!GIT_OBJECT_ID_PATTERN.test(head)) {
    throw stableInspectorFailure('APPROVAL_REPOSITORY_HEAD_UNAVAILABLE', 'Repository committed HEAD is malformed.');
  }

  const gitDirectoryOutput = runReadOnlyGit(
    canonicalRoot,
    ['rev-parse', '--absolute-git-dir'],
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository identity is unavailable.',
  ).trim();
  const commonDirectoryOutput = runReadOnlyGit(
    canonicalRoot,
    ['rev-parse', '--git-common-dir'],
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository identity is unavailable.',
  ).trim();
  const canonicalGitDirectory = canonicalExistingDirectory(
    gitDirectoryOutput,
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository identity is unavailable.',
  );
  const commonDirectoryPath = win32.isAbsolute(commonDirectoryOutput) || isAbsolute(commonDirectoryOutput)
    ? commonDirectoryOutput
    : resolve(canonicalRoot, commonDirectoryOutput);
  const canonicalCommonDirectory = canonicalExistingDirectory(
    commonDirectoryPath,
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository identity is unavailable.',
  );
  let repositoryRootStat;
  let gitDirectoryStat;
  let gitCommonDirectoryStat;
  try {
    repositoryRootStat = lstatSync(canonicalRoot, { bigint: true });
    gitDirectoryStat = lstatSync(canonicalGitDirectory, { bigint: true });
    gitCommonDirectoryStat = lstatSync(canonicalCommonDirectory, { bigint: true });
  } catch {
    throw stableInspectorFailure('APPROVAL_REPOSITORY_ID_UNAVAILABLE', 'Repository identity is unavailable.');
  }
  const objectFormat = runReadOnlyGit(
    canonicalRoot,
    ['rev-parse', '--show-object-format'],
    'APPROVAL_REPOSITORY_ID_UNAVAILABLE',
    'Repository object format is unavailable.',
  ).trim();
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    throw stableInspectorFailure('APPROVAL_REPOSITORY_ID_UNAVAILABLE', 'Repository object format is unsupported.');
  }
  const repositoryId = domainHash(APPROVAL_REPOSITORY_ID_HASH_DOMAIN, {
    repositoryRoot: canonicalRoot,
    gitDirectory: canonicalGitDirectory,
    gitCommonDirectory: canonicalCommonDirectory,
    objectFormat,
    repositoryRootDevice: repositoryRootStat.dev.toString(),
    repositoryRootInode: repositoryRootStat.ino.toString(),
    gitDirectoryDevice: gitDirectoryStat.dev.toString(),
    gitDirectoryInode: gitDirectoryStat.ino.toString(),
    gitCommonDirectoryDevice: gitCommonDirectoryStat.dev.toString(),
    gitCommonDirectoryInode: gitCommonDirectoryStat.ino.toString(),
  });

  const dirty = inspectExactCleanState(canonicalRoot, [
    canonicalRoot,
    canonicalGitDirectory,
    canonicalCommonDirectory,
  ]);
  const finalHead = runReadOnlyGit(
    canonicalRoot,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    'APPROVAL_REPOSITORY_HEAD_UNAVAILABLE',
    'Repository committed HEAD is unavailable.',
  ).trim();
  if (!GIT_OBJECT_ID_PATTERN.test(finalHead) || finalHead !== head) {
    throw stableInspectorFailure(
      'APPROVAL_REPOSITORY_STATE_UNAVAILABLE',
      'Repository committed HEAD changed during the authority inspection.',
    );
  }
  return Object.freeze({
    repositoryRoot: canonicalRoot,
    repositoryId,
    head: finalHead,
    cleanStatePolicy: APPROVAL_CLEAN_STATE_POLICY,
    trackedDirty: dirty.trackedDirty,
    untrackedDirty: dirty.untrackedDirty,
  });
}
