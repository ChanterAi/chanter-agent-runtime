/**
 * Cross-repository approval issuer authenticity.
 *
 * The persisted approval checkpoint authority already proves that an approval
 * observation is immutable, content-addressed, mission-bound, checkpoint-bound,
 * repository-bound, and temporally live. It could not prove *who wrote it*: any
 * process able to write the approval state directory could author a
 * structurally valid observation, and the Runtime would honour it.
 *
 * This module closes that boundary. An accepted observation must now carry an
 * Ed25519 signature from an issuer the Runtime independently trusts.
 *
 * Two decisions are worth stating plainly, because they are what make the proof
 * hold rather than merely look cryptographic:
 *
 *  1. **The signature covers `observationHash`, not a hand-listed field set.**
 *     `observationHash` is already a domain-separated hash over every semantic
 *     field of the observation — mission, operation, action, step, checkpoint,
 *     repository identity, expected HEAD, approval policy, status, approver,
 *     note, evidence references, the checkpoint manifest hash, the observation
 *     instant, and expiry when present. Signing it therefore binds all of them
 *     transitively and exactly, and cannot drift out of sync with the schema the
 *     way a duplicated field list would. The issuer identity and scheme are
 *     signed alongside it so a valid signature cannot be relabelled onto a
 *     different issuer.
 *
 *  2. **The authenticity block is deliberately excluded from `observationHash`.**
 *     Including it would be circular: the hash would have to contain the
 *     signature that is computed over the hash. Excluding it is safe precisely
 *     because the signature binds the hash — swapping authenticity blocks
 *     between observations produces a signature that verifies against the wrong
 *     hash and is refused.
 *
 * Asymmetric verification, not a shared MAC secret: Operator holds private
 * signing material and can issue; the Runtime holds public keys only and can
 * verify but *cannot forge*. No private key material is ever accepted, stored,
 * or transported by this module.
 */
import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';

export const APPROVAL_AUTHENTICITY_SCHEME_ED25519 =
  'chanter.runtime.approval-authenticity.ed25519.v1' as const;

/** Domain separation for the signed byte string. */
export const APPROVAL_AUTHENTICITY_SIGNING_DOMAIN =
  'chanter-runtime-approval-authenticity-ed25519-v1' as const;

export const APPROVAL_AUTHENTICITY_LIMITS = Object.freeze({
  identifier: 256,
  signatureBytes: 64,
  trustedIssuers: 32,
  trustedKeysPerIssuer: 8,
  authorizedPolicyIds: 32,
});

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export type ApprovalAuthenticityRefusalCode =
  | 'APPROVAL_AUTHENTICITY_MISSING'
  | 'APPROVAL_AUTHENTICITY_MALFORMED'
  | 'APPROVAL_AUTHENTICITY_SCHEME_UNSUPPORTED'
  | 'APPROVAL_AUTHENTICITY_ISSUER_UNKNOWN'
  | 'APPROVAL_AUTHENTICITY_KEY_UNKNOWN'
  | 'APPROVAL_AUTHENTICITY_ISSUER_SCOPE_MISMATCH'
  | 'APPROVAL_AUTHENTICITY_VERIFICATION_FAILED'
  | 'APPROVAL_AUTHENTICITY_CONFIGURATION_UNAVAILABLE'
  | 'APPROVAL_AUTHENTICITY_CONFIGURATION_INVALID';

/** The authenticity block carried by an authenticated observation. */
export interface RuntimeApprovalAuthenticity {
  readonly scheme: typeof APPROVAL_AUTHENTICITY_SCHEME_ED25519;
  /** Stable identity of the authority that issued the approval. */
  readonly issuerAuthorityId: string;
  /** Which of that authority's keys signed it, so rotation stays explicit. */
  readonly issuerKeyId: string;
  /** Base64 Ed25519 signature over the canonical signing material. */
  readonly signature: string;
}

export interface RuntimeApprovalTrustedKey {
  readonly keyId: string;
  /** SPKI PEM public key. Private material is never accepted here. */
  readonly publicKey: string;
}

export interface RuntimeApprovalTrustedIssuer {
  readonly authorityId: string;
  /**
   * Approval policies this issuer may authorize. Scope is expressed with the
   * `approvalPolicyId` the checkpoint and observation already bind, so no new
   * identity dimension is invented for it.
   */
  readonly authorizedPolicyIds: readonly string[];
  readonly keys: readonly RuntimeApprovalTrustedKey[];
}

export interface RuntimeApprovalAuthenticityDecision {
  readonly ok: boolean;
  readonly code: ApprovalAuthenticityRefusalCode | 'APPROVAL_AUTHENTICITY_VERIFIED';
  readonly message: string;
  /** Present only on success; recorded as durable evidence by the caller. */
  readonly issuerAuthorityId?: string;
  readonly issuerKeyId?: string;
  readonly scheme?: string;
}

/**
 * The exact fields an accepted observation must expose for verification. Kept
 * structural so this module never depends on the full observation contract.
 */
export interface RuntimeApprovalAuthenticatedObservationView {
  readonly observationHash: string;
  readonly approvalPolicyId: string;
  readonly authenticity?: RuntimeApprovalAuthenticity;
}

export interface RuntimeApprovalTrustStore {
  /** Every configured issuer identity, for evidence and diagnostics. */
  readonly issuerAuthorityIds: readonly string[];
  verifyApprovalObservationAuthenticity(
    observation: RuntimeApprovalAuthenticatedObservationView,
  ): RuntimeApprovalAuthenticityDecision;
}

export class RuntimeApprovalAuthenticityConfigurationError extends Error {
  readonly code: ApprovalAuthenticityRefusalCode;

  constructor(message: string, code: ApprovalAuthenticityRefusalCode = 'APPROVAL_AUTHENTICITY_CONFIGURATION_INVALID') {
    super(message);
    this.name = 'RuntimeApprovalAuthenticityConfigurationError';
    this.code = code;
  }
}

function isCanonicalIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= APPROVAL_AUTHENTICITY_LIMITS.identifier
    && IDENTIFIER_PATTERN.test(value);
}

/**
 * The canonical signed byte string.
 *
 * Deterministic and unambiguous by construction: every component is a
 * constrained token containing no newline, and the components are newline
 * separated, so no two distinct component tuples can produce the same string.
 */
export function approvalAuthenticitySigningMaterial(input: {
  readonly scheme: string;
  readonly issuerAuthorityId: string;
  readonly issuerKeyId: string;
  readonly observationHash: string;
}): string {
  return [
    APPROVAL_AUTHENTICITY_SIGNING_DOMAIN,
    input.scheme,
    input.issuerAuthorityId,
    input.issuerKeyId,
    input.observationHash,
  ].join('\n');
}

function decision(
  code: RuntimeApprovalAuthenticityDecision['code'],
  message: string,
): RuntimeApprovalAuthenticityDecision {
  return { ok: false, code, message };
}

/** Structural validation of an untrusted authenticity block. */
export function normalizeRuntimeApprovalAuthenticity(value: unknown): RuntimeApprovalAuthenticity | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== 'issuerAuthorityId,issuerKeyId,scheme,signature') return null;
  if (record.scheme !== APPROVAL_AUTHENTICITY_SCHEME_ED25519) return null;
  if (!isCanonicalIdentifier(record.issuerAuthorityId)) return null;
  if (!isCanonicalIdentifier(record.issuerKeyId)) return null;
  const signature = record.signature;
  if (
    typeof signature !== 'string'
    || signature.length === 0
    || signature.length > 128
    || !BASE64_PATTERN.test(signature)
  ) return null;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(signature, 'base64');
  } catch {
    return null;
  }
  // Re-encoding must round-trip, so a non-canonical base64 spelling of the same
  // bytes cannot be smuggled through as a distinct authenticity block.
  if (decoded.length !== APPROVAL_AUTHENTICITY_LIMITS.signatureBytes) return null;
  if (decoded.toString('base64') !== signature) return null;
  return Object.freeze({
    scheme: APPROVAL_AUTHENTICITY_SCHEME_ED25519,
    issuerAuthorityId: record.issuerAuthorityId,
    issuerKeyId: record.issuerKeyId,
    signature,
  });
}

interface PreparedIssuer {
  readonly authorityId: string;
  readonly authorizedPolicyIds: ReadonlySet<string>;
  readonly keys: ReadonlyMap<string, KeyObject>;
}

function prepareKey(issuerId: string, key: RuntimeApprovalTrustedKey): KeyObject {
  if (!isCanonicalIdentifier(key.keyId)) {
    throw new RuntimeApprovalAuthenticityConfigurationError(
      `Trusted issuer "${issuerId}" declares a key whose keyId is not a canonical identifier.`,
    );
  }
  if (typeof key.publicKey !== 'string' || key.publicKey.trim().length === 0) {
    throw new RuntimeApprovalAuthenticityConfigurationError(
      `Trusted issuer "${issuerId}" key "${key.keyId}" has no public key material.`,
    );
  }
  // Private material must never enter the trust store, even by accident: a
  // verifier that holds a signing key can forge, which is the whole property
  // asymmetric verification exists to provide.
  if (/PRIVATE KEY/.test(key.publicKey)) {
    throw new RuntimeApprovalAuthenticityConfigurationError(
      `Trusted issuer "${issuerId}" key "${key.keyId}" was given private key material; only public keys are accepted.`,
    );
  }
  let keyObject: KeyObject;
  try {
    keyObject = createPublicKey(key.publicKey);
  } catch {
    // The failure message never echoes key material.
    throw new RuntimeApprovalAuthenticityConfigurationError(
      `Trusted issuer "${issuerId}" key "${key.keyId}" is not a readable public key.`,
    );
  }
  if (keyObject.asymmetricKeyType !== 'ed25519') {
    throw new RuntimeApprovalAuthenticityConfigurationError(
      `Trusted issuer "${issuerId}" key "${key.keyId}" is not an Ed25519 public key.`,
    );
  }
  return keyObject;
}

/**
 * Builds the Runtime's explicit trusted-authority configuration.
 *
 * Every ambiguity is a configuration error rather than a precedence rule:
 * duplicate issuer ids, duplicate key ids, and the same key id carrying
 * different material all fail closed at construction, so a running Runtime can
 * never hold two answers to "which key verifies this issuer".
 */
export function createRuntimeApprovalTrustStore(
  issuers: readonly RuntimeApprovalTrustedIssuer[],
): RuntimeApprovalTrustStore {
  if (!Array.isArray(issuers) || issuers.length === 0) {
    throw new RuntimeApprovalAuthenticityConfigurationError(
      'At least one trusted approval issuer must be configured.',
      'APPROVAL_AUTHENTICITY_CONFIGURATION_UNAVAILABLE',
    );
  }
  if (issuers.length > APPROVAL_AUTHENTICITY_LIMITS.trustedIssuers) {
    throw new RuntimeApprovalAuthenticityConfigurationError('Too many trusted approval issuers are configured.');
  }
  const prepared = new Map<string, PreparedIssuer>();
  for (const issuer of issuers) {
    if (!isCanonicalIdentifier(issuer?.authorityId)) {
      throw new RuntimeApprovalAuthenticityConfigurationError(
        'Every trusted approval issuer needs a canonical authorityId.',
      );
    }
    if (prepared.has(issuer.authorityId)) {
      throw new RuntimeApprovalAuthenticityConfigurationError(
        `Trusted approval issuer "${issuer.authorityId}" is configured more than once.`,
      );
    }
    if (!Array.isArray(issuer.authorizedPolicyIds) || issuer.authorizedPolicyIds.length === 0) {
      throw new RuntimeApprovalAuthenticityConfigurationError(
        `Trusted approval issuer "${issuer.authorityId}" must declare the approval policies it may authorize.`,
      );
    }
    if (issuer.authorizedPolicyIds.length > APPROVAL_AUTHENTICITY_LIMITS.authorizedPolicyIds) {
      throw new RuntimeApprovalAuthenticityConfigurationError(
        `Trusted approval issuer "${issuer.authorityId}" declares too many approval policies.`,
      );
    }
    for (const policyId of issuer.authorizedPolicyIds) {
      if (!isCanonicalIdentifier(policyId)) {
        throw new RuntimeApprovalAuthenticityConfigurationError(
          `Trusted approval issuer "${issuer.authorityId}" declares a non-canonical approval policy id.`,
        );
      }
    }
    if (!Array.isArray(issuer.keys) || issuer.keys.length === 0) {
      throw new RuntimeApprovalAuthenticityConfigurationError(
        `Trusted approval issuer "${issuer.authorityId}" has no trusted verification keys.`,
      );
    }
    if (issuer.keys.length > APPROVAL_AUTHENTICITY_LIMITS.trustedKeysPerIssuer) {
      throw new RuntimeApprovalAuthenticityConfigurationError(
        `Trusted approval issuer "${issuer.authorityId}" declares too many verification keys.`,
      );
    }
    const keys = new Map<string, KeyObject>();
    const fingerprints = new Map<string, string>();
    for (const key of issuer.keys) {
      const keyObject = prepareKey(issuer.authorityId, key);
      const fingerprint = keyObject.export({ type: 'spki', format: 'der' }).toString('base64');
      const existing = fingerprints.get(key.keyId);
      if (existing !== undefined) {
        throw new RuntimeApprovalAuthenticityConfigurationError(
          existing === fingerprint
            ? `Trusted approval issuer "${issuer.authorityId}" repeats key id "${key.keyId}".`
            : `Trusted approval issuer "${issuer.authorityId}" binds key id "${key.keyId}" to two different keys.`,
        );
      }
      fingerprints.set(key.keyId, fingerprint);
      keys.set(key.keyId, keyObject);
    }
    prepared.set(issuer.authorityId, {
      authorityId: issuer.authorityId,
      authorizedPolicyIds: new Set(issuer.authorizedPolicyIds),
      keys,
    });
  }

  return {
    issuerAuthorityIds: Object.freeze([...prepared.keys()]),
    verifyApprovalObservationAuthenticity(observation) {
      if (observation === null || typeof observation !== 'object') {
        return decision('APPROVAL_AUTHENTICITY_MALFORMED', 'The approval observation could not be read for verification.');
      }
      if (!SHA256_PATTERN.test(observation.observationHash ?? '')) {
        return decision('APPROVAL_AUTHENTICITY_MALFORMED', 'The approval observation hash is not canonical.');
      }
      if (observation.authenticity === undefined) {
        return decision(
          'APPROVAL_AUTHENTICITY_MISSING',
          'The approval observation carries no issuer authenticity and cannot authorize execution.',
        );
      }
      // An unsupported scheme must be distinguishable from a malformed block,
      // so it is checked before the strict structural normalization.
      const rawScheme = (observation.authenticity as { scheme?: unknown }).scheme;
      if (typeof rawScheme === 'string' && rawScheme !== APPROVAL_AUTHENTICITY_SCHEME_ED25519) {
        return decision(
          'APPROVAL_AUTHENTICITY_SCHEME_UNSUPPORTED',
          'The approval observation was authenticated with an unsupported scheme.',
        );
      }
      const authenticity = normalizeRuntimeApprovalAuthenticity(observation.authenticity);
      if (authenticity === null) {
        return decision(
          'APPROVAL_AUTHENTICITY_MALFORMED',
          'The approval observation authenticity block is malformed.',
        );
      }
      const issuer = prepared.get(authenticity.issuerAuthorityId);
      if (issuer === undefined) {
        return decision(
          'APPROVAL_AUTHENTICITY_ISSUER_UNKNOWN',
          'The approval observation names an issuer this Runtime does not trust.',
        );
      }
      if (!issuer.authorizedPolicyIds.has(observation.approvalPolicyId)) {
        return decision(
          'APPROVAL_AUTHENTICITY_ISSUER_SCOPE_MISMATCH',
          'The issuing authority is not authorized for this approval policy.',
        );
      }
      const key = issuer.keys.get(authenticity.issuerKeyId);
      if (key === undefined) {
        // Rotation removes a key id from the issuer; a signature made with it
        // stops verifying here, which is what revocation means.
        return decision(
          'APPROVAL_AUTHENTICITY_KEY_UNKNOWN',
          'The approval observation was signed with a key this Runtime no longer trusts.',
        );
      }
      const material = Buffer.from(
        approvalAuthenticitySigningMaterial({
          scheme: authenticity.scheme,
          issuerAuthorityId: authenticity.issuerAuthorityId,
          issuerKeyId: authenticity.issuerKeyId,
          observationHash: observation.observationHash,
        }),
        'utf8',
      );
      let verified = false;
      try {
        verified = verifySignature(null, material, key, Buffer.from(authenticity.signature, 'base64'));
      } catch {
        verified = false;
      }
      if (!verified) {
        return decision(
          'APPROVAL_AUTHENTICITY_VERIFICATION_FAILED',
          'The approval observation signature did not verify against the trusted issuer key.',
        );
      }
      return {
        ok: true,
        code: 'APPROVAL_AUTHENTICITY_VERIFIED',
        message: 'The approval observation was issued by a trusted authority.',
        issuerAuthorityId: authenticity.issuerAuthorityId,
        issuerKeyId: authenticity.issuerKeyId,
        scheme: authenticity.scheme,
      };
    },
  };
}
