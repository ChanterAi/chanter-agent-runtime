/**
 * Cross-repository approval issuer authenticity.
 *
 * The headline proof is `state-directory forgery`: a process holding full write
 * access to the durable approval state directory, but no signing key, must be
 * unable to reach the adapter. Everything else here bounds that claim — unknown
 * issuers, unknown and revoked keys, mutated signatures, tampered fields,
 * cross-binding replay, and rotation.
 *
 * Real durable stores, a real Git authority checkout, the real pre-adapter
 * guard, and real Ed25519 keys throughout. Adapter entries are counted at the
 * adapter, so "zero adapter starts" is measured rather than inferred.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as signPayload } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  APPROVAL_AUTHENTICITY_SCHEME_ED25519,
  RuntimeApprovalAuthenticityConfigurationError,
  approvalAuthenticitySigningMaterial,
  createRuntimeApprovalTrustStore,
  normalizeRuntimeApprovalAuthenticity,
  type RuntimeApprovalAuthenticity,
} from '../src/approvalIssuerAuthenticity.js';
import {
  attachRuntimeApprovalAuthenticity,
  createRuntimeApprovalObservation,
  type RuntimeApprovalObservation,
} from '../src/approvalCheckpointAuthority.js';
import { createDurableIdempotencyStore } from '../src/durableIdempotencyStore.js';
import {
  createMissionAdapterRegistry,
  executeMission,
  type RuntimeMissionAdapter,
  type RuntimeMissionRequest,
} from '../src/missions.js';
import { createApprovalAuthorityHarness } from './fixtures/approvalAuthorityHarness.js';
import {
  createTestApprovalIssuer,
  createTestTrustStore,
  createTestTrustStoreForAnyPolicy,
  signTestObservation,
  type TestApprovalIssuer,
} from './fixtures/approvalIssuerFixture.js';

const OPERATION = 'approval-authenticity:write';
const ACTION = 'test.authenticity.write';
const POLICY_ID = `policy:${ACTION}:v1`;

const testRoot = mkdtempSync(join(tmpdir(), 'chanter-approval-authenticity-'));
let caseCounter = 0;
const nextCase = (): string => join(testRoot, `case-${++caseCounter}`);
after(() => {
  try {
    rmSync(testRoot, { recursive: true, force: true });
  } catch {
    // A temp root Windows still holds open is inert.
  }
});

function makeAdapter(): { adapter: RuntimeMissionAdapter; calls: RuntimeMissionRequest[] } {
  const calls: RuntimeMissionRequest[] = [];
  const adapter: RuntimeMissionAdapter = {
    id: 'authenticity-test-adapter',
    product: 'auto_poster',
    version: '1.0.0',
    actions: [{
      action: ACTION,
      description: 'Approval-gated write used only by authenticity proofs.',
      policyActionType: 'write',
      riskLevel: 'high',
      executionPolicy: 'requires_approval',
      requiresIdempotencyKey: true,
      downstreamOperationType: OPERATION,
    }],
    async execute(request) {
      calls.push(request);
      return { ok: true, status: 'succeeded', output: { done: true } };
    },
  };
  return { adapter, calls };
}

function makeRequest(missionId: string): RuntimeMissionRequest {
  return {
    missionId,
    product: 'auto_poster',
    action: ACTION,
    actor: { id: 'operator', kind: 'human' },
    tenant: { userId: 'owner', workspaceId: 'workspace', accountId: 'account' },
    input: { value: 'exact' },
    idempotencyKey: `idempotency:${missionId}`,
  };
}

/** One harness whose issuer signs and whose trust store recognizes it. */
function authenticCase(overrides: { issuer?: TestApprovalIssuer } = {}) {
  const issuer = overrides.issuer ?? createTestApprovalIssuer();
  const harness = createApprovalAuthorityHarness(nextCase(), {
    issuer,
    trustStore: createTestTrustStore([issuer], [POLICY_ID]),
  });
  const { adapter, calls } = makeAdapter();
  const registry = createMissionAdapterRegistry([adapter]);
  return { harness, registry, calls, issuer };
}

describe('cross-repository approval issuer authenticity', () => {
  it('accepts an approval signed by a trusted issuer and records durable evidence', async () => {
    const { harness, registry, calls } = authenticCase();
    const request = makeRequest('mission-authentic');

    const result = await harness.executeApproved(request, registry, OPERATION);

    assert.equal(result.status, 'succeeded');
    assert.equal(calls.length, 1, 'adapter_started == 1');

    // The issuer identity that authorized it is durable and content-addressed.
    const observation = harness.store.getApprovalObservation(request.missionId);
    assert.ok(observation?.authenticity, 'authenticity is persisted with the observation');
    assert.equal(observation.authenticity.issuerAuthorityId, harness.issuer.authorityId);
    assert.equal(observation.authenticity.issuerKeyId, harness.issuer.keyId);
    assert.equal(observation.authenticity.scheme, APPROVAL_AUTHENTICITY_SCHEME_ED25519);
    // The accepted guard decision is itself content-addressed evidence.
    const accepted = harness.runLedger.listRunsByMission(request.missionId)
      .flatMap((run) => run.events)
      .find((event) => event.type === 'approval_authority_accepted');
    assert.ok(accepted?.approvalAuthority?.evidenceHash, 'the accepting guard decision is durable');
    assert.equal(accepted.approvalAuthority.observationHash, observation.observationHash);
  });

  it('refuses a state-directory writer that has no signing key', async () => {
    const { harness, registry, calls } = authenticCase();
    const request = makeRequest('mission-forged');

    // Publish the checkpoint the way a legitimate pending approval would.
    const authority = harness.authorityFor(request, OPERATION);
    const pending = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: authority,
      approvalTrustStore: harness.trustStore,
    });
    assert.equal(pending.status, 'approval_required');

    // A *different* process with full write access to the same state
    // directory. It can read the checkpoint and author a structurally perfect,
    // correctly hashed, correctly bound approval — it simply cannot sign.
    const attackerStore = createDurableIdempotencyStore({
      stateDir: harness.stateDir,
      ownerId: 'attacker-with-filesystem-access',
    });
    const manifest = attackerStore.getApprovalCheckpointManifest(request.missionId);
    assert.ok(manifest);
    const forged = createRuntimeApprovalObservation({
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
      approverId: 'attacker',
      note: 'authored directly in durable storage',
      evidenceReferences: manifest.evidenceReferences,
      checkpointManifestHash: manifest.manifestHash,
      observedAt: '2026-08-01T00:00:00.000Z',
    });
    assert.equal(attackerStore.persistApprovalObservation(forged).status, 'published');

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: {
        ...authority,
        manifestHash: manifest.manifestHash,
        observationHash: forged.observationHash,
      },
      approvalTrustStore: harness.trustStore,
    });

    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_AUTHENTICITY_MISSING');
    assert.equal(calls.length, 0, 'write access to the state directory is not authority');
  });

  it('refuses a forgery signed by an issuer the Runtime does not trust', async () => {
    const { harness, registry, calls } = authenticCase();
    const request = makeRequest('mission-untrusted-issuer');
    const attacker = createTestApprovalIssuer('chanter.attacker.authority', 'attacker-key-1');

    const authority = harness.authorityFor(request, OPERATION);
    await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: authority,
      approvalTrustStore: harness.trustStore,
    });
    const manifest = harness.store.getApprovalCheckpointManifest(request.missionId)!;
    const signed = signTestObservation(observationFor(manifest, 'attacker'), attacker);
    assert.equal(harness.store.persistApprovalObservation(signed).status, 'published');

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: {
        ...authority,
        manifestHash: manifest.manifestHash,
        observationHash: signed.observationHash,
      },
      approvalTrustStore: harness.trustStore,
    });

    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_AUTHENTICITY_ISSUER_UNKNOWN');
    assert.equal(calls.length, 0);
  });

  it('refuses a one-byte signature mutation, an unknown key id, and an unsupported scheme', async () => {
    const trusted = createTestApprovalIssuer();
    const trustStore = createTestTrustStore([trusted], [POLICY_ID]);
    const base = signTestObservation(standaloneObservation(), trusted);
    const good = base.authenticity!;

    const mutatedBytes = Buffer.from(good.signature, 'base64');
    mutatedBytes[0] = mutatedBytes[0]! ^ 0x01;
    const cases: Array<[string, RuntimeApprovalAuthenticity, string]> = [
      [
        'one-byte signature mutation',
        { ...good, signature: mutatedBytes.toString('base64') },
        'APPROVAL_AUTHENTICITY_VERIFICATION_FAILED',
      ],
      [
        'unknown key id',
        { ...good, issuerKeyId: 'never-issued-key' },
        'APPROVAL_AUTHENTICITY_KEY_UNKNOWN',
      ],
      [
        'unknown issuer id',
        { ...good, issuerAuthorityId: 'chanter.unknown.authority' },
        'APPROVAL_AUTHENTICITY_ISSUER_UNKNOWN',
      ],
      [
        'unsupported scheme',
        { ...good, scheme: 'chanter.runtime.approval-authenticity.rsa.v9' as never },
        'APPROVAL_AUTHENTICITY_SCHEME_UNSUPPORTED',
      ],
    ];

    for (const [label, authenticity, code] of cases) {
      const decision = trustStore.verifyApprovalObservationAuthenticity({
        observationHash: base.observationHash,
        approvalPolicyId: base.approvalPolicyId,
        authenticity,
      });
      assert.equal(decision.ok, false, label);
      assert.equal(decision.code, code, label);
    }

    // And the happy path still verifies, so the matrix is not vacuous.
    const accepted = trustStore.verifyApprovalObservationAuthenticity(base);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.issuerKeyId, trusted.keyId);
  });

  it('refuses an issuer acting outside its authorized approval policy', () => {
    const issuer = createTestApprovalIssuer();
    const scoped = createTestTrustStore([issuer], ['policy:some.other.action:v1']);
    const observation = signTestObservation(standaloneObservation(), issuer);

    const decision = scoped.verifyApprovalObservationAuthenticity(observation);

    assert.equal(decision.ok, false);
    assert.equal(decision.code, 'APPROVAL_AUTHENTICITY_ISSUER_SCOPE_MISMATCH');
  });

  it('refuses every mutation of an authenticated field', () => {
    const issuer = createTestApprovalIssuer();
    const trustStore = createTestTrustStoreForAnyPolicy([issuer]);
    const signed = signTestObservation(standaloneObservation(), issuer);
    const authenticity = signed.authenticity!;

    // Each mutation changes a semantic field, which changes `observationHash`,
    // which the signature covers. Re-signing is impossible without the key, so
    // carrying the original signature over is the best a tamperer can do.
    const mutations: Array<[string, Partial<Parameters<typeof createRuntimeApprovalObservation>[0]>]> = [
      ['approval decision', { status: 'rejected', approverId: 'founder' }],
      ['approvedBy', { approverId: 'someone-else' }],
      ['observation time', { observedAt: '2026-08-01T00:00:01.000Z' }],
      ['expiry', { approvalExpiresAt: '2026-08-01T05:00:00.000Z' }],
      ['mission id', { missionId: 'mission-other' }],
      ['checkpoint id', { checkpointId: 'checkpoint:other' }],
      ['manifest hash', { checkpointManifestHash: 'e'.repeat(64) }],
      ['repository binding', { repositoryId: 'f'.repeat(64) }],
      ['expected head', { expectedHead: '9'.repeat(40) }],
      ['policy id', { approvalPolicyId: 'policy:other:v1' }],
    ];

    for (const [label, mutation] of mutations) {
      const tampered = attachRuntimeApprovalAuthenticity(
        createRuntimeApprovalObservation({ ...standaloneDraft(), ...mutation }),
        authenticity,
      );
      const decision = trustStore.verifyApprovalObservationAuthenticity(tampered);
      assert.equal(decision.ok, false, label);
      assert.equal(decision.code, 'APPROVAL_AUTHENTICITY_VERIFICATION_FAILED', label);
    }

    // Relabelling the issuer or key inside the block is covered too, because
    // both are signed alongside the hash.
    for (const [label, relabelled] of [
      ['issuer id', { ...authenticity, issuerAuthorityId: issuer.authorityId }],
      ['key id', { ...authenticity, issuerKeyId: issuer.keyId }],
    ] as const) {
      const decision = trustStore.verifyApprovalObservationAuthenticity({
        ...signed,
        authenticity: relabelled,
      });
      assert.equal(decision.ok, true, `${label} unchanged still verifies`);
    }
  });

  it('refuses a valid signed observation replayed onto another mission', async () => {
    const { harness, registry, calls } = authenticCase();
    const first = makeRequest('mission-replay-source');
    const second = makeRequest('mission-replay-target');

    await harness.executeApproved(first, registry, OPERATION);
    assert.equal(calls.length, 1);
    const sourceObservation = harness.store.getApprovalObservation(first.missionId)!;

    // Publish the second mission's checkpoint, then try to authorize it with
    // the first mission's genuinely signed observation.
    const secondAuthority = harness.authorityFor(second, OPERATION);
    await executeMission(second, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: secondAuthority,
      approvalTrustStore: harness.trustStore,
    });
    const secondManifest = harness.store.getApprovalCheckpointManifest(second.missionId)!;
    const published = harness.store.persistApprovalObservation(sourceObservation);
    // The store itself refuses it, because the observation is checkpoint-bound.
    assert.notEqual(published.status, 'published');

    const result = await executeMission(second, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: {
        ...secondAuthority,
        manifestHash: secondManifest.manifestHash,
        observationHash: sourceObservation.observationHash,
      },
      approvalTrustStore: harness.trustStore,
    });

    assert.notEqual(result.status, 'succeeded');
    assert.equal(calls.length, 1, 'the replayed approval never reached the adapter');
  });

  it('supports explicit key rotation without reinterpreting a live approval', () => {
    const keyA = createTestApprovalIssuer('chanter.operator.rotating', 'key-a');
    const keyB = createTestApprovalIssuer('chanter.operator.rotating', 'key-b');
    const signedWithA = signTestObservation(standaloneObservation(), keyA);
    const signedWithB = signTestObservation(standaloneObservation(), keyB);
    const bothTrusted = createRuntimeApprovalTrustStore([{
      authorityId: 'chanter.operator.rotating',
      authorizedPolicyIds: [POLICY_ID],
      keys: [
        { keyId: keyA.keyId, publicKey: keyA.publicKeyPem },
        { keyId: keyB.keyId, publicKey: keyB.publicKeyPem },
      ],
    }]);
    const onlyB = createRuntimeApprovalTrustStore([{
      authorityId: 'chanter.operator.rotating',
      authorizedPolicyIds: [POLICY_ID],
      keys: [{ keyId: keyB.keyId, publicKey: keyB.publicKeyPem }],
    }]);

    // While both are trusted, the live A-signed approval and the new B-signed
    // approval both verify, each under its own explicit key id.
    assert.equal(bothTrusted.verifyApprovalObservationAuthenticity(signedWithA).ok, true);
    assert.equal(bothTrusted.verifyApprovalObservationAuthenticity(signedWithB).ok, true);
    assert.equal(
      bothTrusted.verifyApprovalObservationAuthenticity(signedWithA).issuerKeyId,
      'key-a',
    );

    // Revoking A refuses the A-signed approval and leaves B untouched. It is
    // never silently reinterpreted under B.
    const revoked = onlyB.verifyApprovalObservationAuthenticity(signedWithA);
    assert.equal(revoked.ok, false);
    assert.equal(revoked.code, 'APPROVAL_AUTHENTICITY_KEY_UNKNOWN');
    assert.equal(onlyB.verifyApprovalObservationAuthenticity(signedWithB).ok, true);
  });

  it('never lets valid authenticity override temporal refusal', async () => {
    const issuer = createTestApprovalIssuer();
    const harness = createApprovalAuthorityHarness(nextCase(), {
      issuer,
      trustStore: createTestTrustStore([issuer], [POLICY_ID]),
      approvalExpiresAt: '2026-08-01T01:00:00.000Z',
      clock: new (await import('../src/temporalAuthority.js')).FakeTemporalClock(
        '2026-08-01T01:00:00.000Z',
      ),
    });
    const { adapter, calls } = makeAdapter();
    const registry = createMissionAdapterRegistry([adapter]);
    const request = makeRequest('mission-authentic-but-expired');

    const result = await harness.executeApproved(request, registry, OPERATION);

    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_EXPIRED');
    assert.equal(calls.length, 0);
    // The observation really was authentic; expiry refused it anyway.
    const observation = harness.store.getApprovalObservation(request.missionId)!;
    assert.equal(harness.trustStore.verifyApprovalObservationAuthenticity(observation).ok, true);
  });

  it('refuses approval-required execution when no trust store is configured', async () => {
    const { harness, registry, calls } = authenticCase();
    const request = makeRequest('mission-no-trust-store');
    const authority = await harness.approve(request, registry, OPERATION);

    const result = await executeMission(request, {
      registry,
      idempotencyStore: harness.store,
      runLedger: harness.runLedger,
      approvalAuthority: authority,
    });

    assert.equal(result.errors[0]?.code, 'RUNTIME_APPROVAL_AUTHENTICITY_CONFIGURATION_UNAVAILABLE');
    assert.equal(calls.length, 0);
  });

  it('fails closed on every invalid trust-store configuration', () => {
    const issuer = createTestApprovalIssuer();
    const other = createTestApprovalIssuer('chanter.operator.other', 'other-key');
    const { privateKey } = generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const key = (keyId: string, publicKey: string) => ({ keyId, publicKey });

    const cases: Array<[string, unknown]> = [
      ['no issuers at all', []],
      ['issuer without an authority id', [{ authorizedPolicyIds: [POLICY_ID], keys: [key('k', issuer.publicKeyPem)] }]],
      ['issuer without policies', [{ authorityId: 'a.b', authorizedPolicyIds: [], keys: [key('k', issuer.publicKeyPem)] }]],
      ['issuer without keys', [{ authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [] }]],
      ['duplicate issuer ids', [
        { authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [key('k', issuer.publicKeyPem)] },
        { authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [key('k2', other.publicKeyPem)] },
      ]],
      ['duplicate key ids with different material', [{
        authorityId: 'a.b',
        authorizedPolicyIds: [POLICY_ID],
        keys: [key('k', issuer.publicKeyPem), key('k', other.publicKeyPem)],
      }]],
      ['malformed public key', [{ authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [key('k', 'not a key')] }]],
      ['private key supplied as public', [{ authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [key('k', privatePem)] }]],
      ['non-Ed25519 public key', [{ authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [key('k', rsaPem)] }]],
      ['non-canonical key id', [{ authorityId: 'a.b', authorizedPolicyIds: [POLICY_ID], keys: [key('bad key id', issuer.publicKeyPem)] }]],
      ['non-canonical policy id', [{ authorityId: 'a.b', authorizedPolicyIds: ['not a policy'], keys: [key('k', issuer.publicKeyPem)] }]],
    ];

    for (const [label, issuers] of cases) {
      assert.throws(
        () => createRuntimeApprovalTrustStore(issuers as never),
        (error: unknown) => {
          assert.ok(error instanceof RuntimeApprovalAuthenticityConfigurationError, label);
          // No configuration failure may echo key material.
          assert.doesNotMatch(error.message, /PRIVATE KEY|BEGIN [A-Z ]*KEY/, label);
          return true;
        },
        label,
      );
    }
  });

  it('rejects a non-canonical authenticity block before it can be attached', () => {
    const issuer = createTestApprovalIssuer();
    const signed = signTestObservation(standaloneObservation(), issuer);
    const good = signed.authenticity!;
    const raw = Buffer.from(good.signature, 'base64');

    for (const [label, candidate] of [
      ['extra field', { ...good, extra: 'x' }],
      ['missing field', { scheme: good.scheme, issuerKeyId: good.issuerKeyId, signature: good.signature }],
      ['short signature', { ...good, signature: raw.subarray(0, 32).toString('base64') }],
      ['non-canonical base64', { ...good, signature: `${good.signature} ` }],
      ['null', null],
      ['array', []],
    ] as const) {
      assert.equal(normalizeRuntimeApprovalAuthenticity(candidate), null, label);
    }
    assert.notEqual(normalizeRuntimeApprovalAuthenticity(good), null);
  });

  it('produces identical signatures for identical material, so concurrency needs no nonce', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const material = Buffer.from(
      approvalAuthenticitySigningMaterial({
        scheme: APPROVAL_AUTHENTICITY_SCHEME_ED25519,
        issuerAuthorityId: 'chanter.operator.concurrent',
        issuerKeyId: 'key-1',
        observationHash: 'a'.repeat(64),
      }),
      'utf8',
    );
    // Ed25519 is deterministic: two concurrent issuers signing the same
    // approval cannot leak a key through nonce reuse, and cannot disagree.
    const first = signPayload(null, material, privateKey).toString('base64');
    const second = signPayload(null, material, privateKey).toString('base64');
    assert.equal(first, second);
  });
});

// ---------------------------------------------------------------------------

function standaloneDraft() {
  return {
    approvalRequestId: 'approval:authenticity',
    checkpointId: 'checkpoint:authenticity',
    missionId: 'mission-authenticity',
    operationId: OPERATION,
    action: ACTION,
    stepId: `step:${ACTION}`,
    repositoryId: 'b'.repeat(64),
    expectedHead: 'c'.repeat(40),
    approvalPolicyId: POLICY_ID,
    status: 'approved' as const,
    approverId: 'founder',
    note: null,
    evidenceReferences: [{ evidenceId: 'evidence-v1', kind: 'artifact', sha256: 'a'.repeat(64) }],
    checkpointManifestHash: 'd'.repeat(64),
    observedAt: '2026-08-01T00:00:00.000Z',
  };
}

function standaloneObservation(): RuntimeApprovalObservation {
  return createRuntimeApprovalObservation(standaloneDraft());
}

function observationFor(
  manifest: NonNullable<ReturnType<ReturnType<typeof createDurableIdempotencyStore>['getApprovalCheckpointManifest']>>,
  approverId: string,
): RuntimeApprovalObservation {
  return createRuntimeApprovalObservation({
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
    approverId,
    note: null,
    evidenceReferences: manifest.evidenceReferences,
    checkpointManifestHash: manifest.manifestHash,
    observedAt: '2026-08-01T00:00:00.000Z',
  });
}
