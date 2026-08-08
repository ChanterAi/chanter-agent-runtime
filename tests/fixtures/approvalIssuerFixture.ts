/**
 * Disposable approval issuer for Runtime tests.
 *
 * Before this contract existed the fixtures authored observations directly,
 * which is precisely the bypass the authenticity boundary closes: a test that
 * can write the state directory could mint authority. Fixtures now hold a real,
 * per-process Ed25519 key and sign exactly the way Operator does, so every
 * existing approval proof is re-proved *through* the issuer boundary rather
 * than around it.
 *
 * The key is generated per test run and never leaves the process.
 */
import { generateKeyPairSync, sign as signPayload, type KeyObject } from 'node:crypto';

import {
  attachRuntimeApprovalAuthenticity,
  type RuntimeApprovalObservation,
} from '../../src/approvalCheckpointAuthority.js';
import {
  APPROVAL_AUTHENTICITY_SCHEME_ED25519,
  approvalAuthenticitySigningMaterial,
  createRuntimeApprovalTrustStore,
  type RuntimeApprovalAuthenticity,
  type RuntimeApprovalTrustedIssuer,
  type RuntimeApprovalTrustStore,
} from '../../src/approvalIssuerAuthenticity.js';

export const TEST_ISSUER_AUTHORITY_ID = 'chanter.operator.test-authority';
export const TEST_ISSUER_KEY_ID = 'test-key-1';

export interface TestApprovalIssuer {
  readonly authorityId: string;
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly privateKey: KeyObject;
  /** Signs the exact material the Runtime verifies. */
  authenticityFor(observationHash: string): RuntimeApprovalAuthenticity;
}

const issuersByIdentity = new Map<string, TestApprovalIssuer>();

/**
 * Memoized per identity so every harness in one test process shares a key, and
 * a spawned worker can be handed the matching *public* half. A distinct
 * authority or key id still mints a genuinely separate keypair, which is what
 * the unknown-issuer and unknown-key proofs rely on.
 */
export function createTestApprovalIssuer(
  authorityId: string = TEST_ISSUER_AUTHORITY_ID,
  keyId: string = TEST_ISSUER_KEY_ID,
): TestApprovalIssuer {
  const cacheKey = `${authorityId}
${keyId}`;
  const cached = issuersByIdentity.get(cacheKey);
  if (cached !== undefined) return cached;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const issuer: TestApprovalIssuer = {
    authorityId,
    keyId,
    publicKeyPem,
    privateKey,
    authenticityFor(observationHash) {
      const material = Buffer.from(
        approvalAuthenticitySigningMaterial({
          scheme: APPROVAL_AUTHENTICITY_SCHEME_ED25519,
          issuerAuthorityId: authorityId,
          issuerKeyId: keyId,
          observationHash,
        }),
        'utf8',
      );
      return {
        scheme: APPROVAL_AUTHENTICITY_SCHEME_ED25519,
        issuerAuthorityId: authorityId,
        issuerKeyId: keyId,
        signature: signPayload(null, material, privateKey).toString('base64'),
      };
    },
  };
  issuersByIdentity.set(cacheKey, issuer);
  return issuer;
}

/** Public trusted-issuer configuration; never carries private material. */
export function testTrustedIssuerConfig(
  issuer: TestApprovalIssuer,
  authorizedPolicyIds: readonly string[],
): RuntimeApprovalTrustedIssuer {
  return {
    authorityId: issuer.authorityId,
    authorizedPolicyIds,
    keys: [{ keyId: issuer.keyId, publicKey: issuer.publicKeyPem }],
  };
}

/** Trust store recognizing the given issuers for the given approval policies. */
export function createTestTrustStore(
  issuers: readonly TestApprovalIssuer[],
  authorizedPolicyIds: readonly string[],
): RuntimeApprovalTrustStore {
  return createRuntimeApprovalTrustStore(
    issuers.map((issuer) => ({
      authorityId: issuer.authorityId,
      authorizedPolicyIds,
      keys: [{ keyId: issuer.keyId, publicKey: issuer.publicKeyPem }],
    })),
  );
}

/**
 * Trust store that authorizes its issuers for whichever approval policy an
 * observation names.
 *
 * Fixtures mint a policy id per action, so pinning a fixed list here would make
 * the shared harness unusable. Issuer *scope* is therefore proven separately
 * and explicitly with `createTestTrustStore`, which takes a real policy list —
 * this helper exists only so the pre-existing approval proofs can be re-proved
 * through a real signature.
 */
export function createTestTrustStoreForAnyPolicy(
  issuers: readonly TestApprovalIssuer[],
): RuntimeApprovalTrustStore {
  const byPolicy = new Map<string, RuntimeApprovalTrustStore>();
  return {
    issuerAuthorityIds: issuers.map((issuer) => issuer.authorityId),
    verifyApprovalObservationAuthenticity(observation) {
      const policyId = observation.approvalPolicyId;
      let store = byPolicy.get(policyId);
      if (store === undefined) {
        store = createTestTrustStore(issuers, [policyId]);
        byPolicy.set(policyId, store);
      }
      return store.verifyApprovalObservationAuthenticity(observation);
    },
  };
}

/**
 * Signs an observation with this process's shared test issuer, so a test that
 * builds an observation by hand still goes through the real issuer boundary and
 * keeps proving whatever it was written to prove.
 */
export function signTestObservation(
  observation: RuntimeApprovalObservation,
  issuer: TestApprovalIssuer = createTestApprovalIssuer(),
): RuntimeApprovalObservation {
  return attachRuntimeApprovalAuthenticity(
    observation,
    issuer.authenticityFor(observation.observationHash),
  );
}
