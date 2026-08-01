# CHANTER OS — Unified Current-Head Approval Handoff P0-A Result V1

## Verdict

**PARTIAL — the seam is implemented and proven; one contract field (approval expiry) is not.**

Every requirement of this mission is now implemented and proven by executable tests against
real Git checkouts and real OS processes, with one honest exception: the persisted approval
observation has no **expiry** vocabulary. The prerequisite contract called for
`status/rejection/expiry`; `approved` and `rejected` exist and are proven, `expired` does
not exist. Because that acceptance criterion is not met, this result does not claim PASS.

This supersedes the previous V1 of this artifact, which reported "Implemented seam: none"
and "Production source files changed: 0". That statement was true when written and is now
stale: the prerequisite it recommended (**Persisted Approval Checkpoint Authority P0-0**)
was subsequently implemented on this branch, which is what closes the P0-A blocker.

## Repository and Branch

- Repository: `C:\Users\IT\OneDrive\Desktop\CHANTER\apps\chanter-agent-runtime`
- Branch: `os/persisted-approval-checkpoint-authority-p0-0`
- Remote: `origin` → `https://github.com/chanterAi/chanter-agent-runtime.git`
- Branch upstream: **none configured** (`git rev-parse @{u}` exits 128)
- Base commit: `df3b85efaf60a8f45c06d9d229c65984463f10f9`
- Implementation commit: `244c93f7feeb26f8ee2973e04d5db1e061f35b76`
  (`feat(runtime): bind approval handoff to current head`)
- Relative to local `master` at base: 4 commits ahead, 0 behind
- Push status: **nothing pushed**

## Implemented Seam

One new module owns the contract; execution and persistence stay with their existing owners.

| File | Role |
| --- | --- |
| `src/approvalCheckpointAuthority.ts` (new, 1727 lines) | Wire shapes, domain-separated hashes, immutable store capability types, synchronous read-only Git inspection |
| `src/durableIdempotencyStore.ts` | Immutable publication of checkpoint / observation / evidence; exact claim retirement |
| `src/missions.ts` | Approval-required control flow, pre-adapter authority guard, claim release/abandon |
| `src/missionRunLedger.ts` | New lifecycle events and the safe authority projection |
| `src/durableMissionRunLedger.ts` | Content-aware validation of approval-bound runs |
| `src/missionReconciliation.ts` | Carries the authority binding into candidate classification |
| `src/index.ts` | Public export surface |

### Canonical handoff contract

`RuntimeApprovalCheckpointManifest` binds: `missionId`, `operationId`, `action`, `stepId`,
`checkpointId`, `repositoryId`, `repositoryRoot`, `expectedHead`, `cleanStatePolicy`,
`approvalRequestId`, `approvalPolicyId`, `idempotencyKey`, `payloadHash`,
`evidenceReferences`, `createdAt`, `manifestHash`.

`RuntimeApprovalObservation` binds the same identity plus `status`, `approverId`, `note`,
`checkpointManifestHash`, `observedAt`, `observationHash`. **No expiry field exists.**

`createApprovalAuthorityBindingHash(manifest, observation)` produces the
`approvalAuthorityBindingHash` that was added to `RuntimeMissionReplayBinding` and is
compared exactly by `replayBindingsEqual`, so an unbound or wrong-authority retry can no
longer converge on a stored replay result.

`RuntimeApprovalAuthorityEvidence` is content-addressed with no timestamp, owner, PID, or
path, so identical decisions hash to identical evidence.

### The single execution authority

The durable mission claim remains the only consumption truth — no second consumed lock was
added. The authority guard runs **after** `claim_acquired` is durably recorded and
**immediately before** `adapter_started`, recomputing manifest, observation, binding hash,
repository identity, exact HEAD, and clean state. On refusal it persists refusal evidence,
then retires **only that exact claim** via `retireClaim({missionId, claimId, state:'active'})`;
a CAS conflict is reported as `RUNTIME_APPROVAL_CLAIM_OWNERSHIP_LOST` and the run is left
unresolved rather than repaired.

`src/durableMissionRunLedger.ts` enforces the invariant at the persistence layer, not only
in control flow: an approval-bound `adapter_started` is rejected unless it immediately
follows `approval_authority_accepted` on the exact same claim.

## Guarantee Boundary (stated explicitly, not implied)

The guarantee is **exact at the pre-adapter decision point**. It is not a pinned or locked
checkout for the duration of adapter execution. A checkout mutated after
`approval_authority_accepted` and during adapter execution is **not** prevented. Closing
that window requires a pinned immutable worktree or repository lock and was not in scope.

Clean state uses `tracked_and_untracked`: `git status --porcelain=v1 -z --untracked-files=all
--ignored=matching`, where `??` and `!!` both count as an untracked conflict. Ignored files
are therefore refusals, which is deliberate strictness.

## Refusal and Proof Matrix

All proofs are in `tests/approvalCheckpointAuthority.test.ts` (44 tests) unless noted.

| Required proof/refusal | Result | Proving test |
| --- | --- | --- |
| Happy path: approved, exact HEAD, one continuation | PASS | `resumes from persisted approval and executes exactly once with a bound claim` |
| Pause/restart reconstruction | PASS | `reconstructs the durable store and run ledger before the approved resume` |
| Real process boundary between checkpoint and resume | PASS | `survives a real process boundary between checkpoint and approved resume` |
| Crash after observation publication | PASS | `survives a real process crash immediately after immutable approval observation publication` |
| Post-claim, pre-guard crash | PASS | `leaves a post-claim pre-guard crash explicitly fail-closed across restart` |
| Refusal-evidence-before-release crash | PASS | `leaves refusal-evidence-before-release crash fail-closed and attributable` |
| HEAD advanced A → B | PASS | `refuses an advanced HEAD after claim acquisition and releases only that claim` |
| HEAD moved backward/replaced | PASS | `refuses a moved-backward HEAD before adapter execution` |
| Substituted checkout | PASS | `refuses a substituted checkout at the same path` |
| Dirty checkout (tracked + strict untracked) | PASS | `refuses tracked and strict untracked dirt and safely permits a clean retry` |
| Wrong mission/operation/repository/checkpoint authority | PASS | `rejects wrong authority hashes before claim acquisition`; `refuses resume authority from another mission…`; `rejects mismatched operation, step, checkpoint, request, repository, HEAD, and policy authority` |
| Missing approval → resumable checkpoint, no claim | PASS | `publishes one immutable pending checkpoint and takes no execution claim` |
| Rejected approval | PASS | `honors a rejected persisted observation and keeps its publication immutable` |
| **Expired approval** | **NOT IMPLEMENTED** | No expiry vocabulary exists in the observation contract |
| Mutated handoff/evidence binding | PASS | `rejects mutated persisted checkpoint bytes…`; `rejects mutated persisted observation bytes…`; `refuses a recomputed observation whose evidence reference changed…` |
| Duplicate resume | PASS | Second `executeApproved` returns `duplicate`, adapter called once |
| Competing valid resumes, exactly one winner | PASS | `gives exactly one of two competing resume processes execution authority` — two real gated processes, exactly one `succeeded`, exactly one effect file |
| Conflicting concurrent checkpoint publication | PASS | `publishes exactly one of two conflicting checkpoints across processes` |
| Unbound execution fails closed | PASS | `fails closed when transient approval has no persisted authority`; `fails closed for in-memory, non-claim, missing-ledger, and missing-key approval execution` |
| Temporary-index cleanup (success and failure) | PASS | `removes its temporary index storage after successful and failed inspections` |
| Repository mutation safety | PASS | `never mutates the inspected checkout during inspection or an approved execution` |
| Repository inspection cannot be subverted | PASS | fsmonitor/post-index-change hooks, inherited `GIT_*` env, PATH mutation, TEMP mutation, assume-unchanged/skip-worktree, clean-filter attributes, attribute sentinels, replace refs, submodules |
| Pre-existing deterministic regression | PASS | 534/534 |

### Work completed in this continuation

Two required verifications had **no** proof and were added:

1. `removes its temporary index storage after successful and failed inspections` — runs the
   inspector in a child process with a private `TEMP`/`TMP`/`TMPDIR`, then asserts that
   private root is empty. A missing temporary root is used as a positive control so the
   emptiness assertion proves cleanup rather than a wrong lookup. The child-process design
   is deliberate: six other test files inspect repositories, `node --test` runs files
   concurrently, and sampling the shared system temp root would have raced them.
2. `never mutates the inspected checkout during inspection or an approved execution` —
   content-fingerprints the whole checkout including `.git`, before and after three
   inspections and a full checkpoint → approval → guarded resume lifecycle. Positive
   controls assert the fingerprint covers `.git/HEAD` and the worktree and does change when
   content changes, so the equality assertion cannot pass vacuously.

One defect was fixed: `src/index.ts:249` contained double-encoded box-drawing characters
(`â”€â”€`) where every other section header uses `──`.

## Behavior Change (breaking, cross-repository)

An approval-required action **no longer executes on a transient approval**. Previously
`approval: { approved: true, approvedBy: 'x' }` was sufficient. Now, without
`options.approvalAuthority` plus a durable approval-capable store, a run ledger, and a
nonblank idempotency key, `executeMission` returns `failed` with
`RUNTIME_APPROVAL_PERSISTED_AUTHORITY_REQUIRED` (or the matching
`RUNTIME_APPROVAL_DURABLE_STORE_REQUIRED` / `RUNTIME_APPROVAL_CLAIM_STORE_REQUIRED` /
`RUNTIME_APPROVAL_RUN_LEDGER_REQUIRED` / `MISSING_IDEMPOTENCY_KEY`).

There are **zero in-repo production callers** of `executeMission`; it is a library export.
Downstream consumers (Operator, AutoPoster, Loop Governor integrations) that execute
approval-required actions will fail closed until they supply persisted authority. This is
the intended safety property, but it is a breaking change and must be sequenced.

## Validation Evidence

All commands run in the target repository at the working tree described above.

| Command | Result |
| --- | --- |
| `npm run typecheck` | PASS, exit 0 |
| `npm run build` | PASS, exit 0 |
| `node --test dist/tests/approvalCheckpointAuthority.test.js` — run 1 of 3 | PASS, exit 0; 44 tests, 44 passed, 0 failed |
| run 2 of 3 | PASS, exit 0; 44 tests, 44 passed, 0 failed |
| run 3 of 3 | PASS, exit 0; 44 tests, 44 passed, 0 failed |
| Directly affected regression bundle (9 files: `missions`, `durableIdempotencyStore`, `durableMissionRunLedger`, `durableMissionReconciliation`, `durableEndToEndMissionProof`, `adapters/autoPosterMissionAdapter`, `adapters/loopGovernorMissionAdapter`, `approvalGates`, `temporalAuthority`) | PASS, exit 0; 271 tests, 60 suites, 271 passed, 0 failed; 190.973 s |
| `npm test` (canonical deterministic suite) | PASS, exit 0; 534 tests, 123 suites, 534 passed, 0 failed; 196.060 s |
| `git diff --check` | PASS, exit 0 |

Baseline at `df3b85e` was 476 tests. This slice adds 58 (534 − 476). No test was deleted,
skipped, or marked todo: the run reports `# skipped 0` and `# todo 0`.

No failure outside this diff was observed, so no unrelated failure was fixed.

## Changed Files

Modified (tracked): 14 files, **+3518 / −383**

`src/durableIdempotencyStore.ts`, `src/durableMissionRunLedger.ts`, `src/index.ts`,
`src/missionReconciliation.ts`, `src/missionRunLedger.ts`, `src/missions.ts`,
`tests/adapters/autoPosterMissionAdapter.test.ts`,
`tests/adapters/loopGovernorMissionAdapter.test.ts`,
`tests/durableEndToEndMissionProof.test.ts`, `tests/durableIdempotencyStore.test.ts`,
`tests/durableMissionReconciliation.test.ts`, `tests/durableMissionRunLedger.test.ts`,
`tests/fixtures/durableMissionProofWorker.ts`, `tests/missions.test.ts`

Added: `src/approvalCheckpointAuthority.ts` (1727), `tests/approvalCheckpointAuthority.test.ts`
(1736), `tests/fixtures/approvalAuthorityHarness.ts` (172),
`tests/fixtures/approvalAuthorityWorker.ts` (224), and this artifact.

`dist/` is gitignored and is not committed.

### Pre-existing artifact preservation

Verified unchanged; hashes recomputed and matched byte for byte:

| Pre-existing untracked artifact | SHA-256 | Status |
| --- | --- | --- |
| `CHANTER_AGENT_RUNTIME_DURABLE_MISSION_CLAIM_REPLAY_P0_RESULT_V1.md` | `154ac73886088b652906a9bfa7eccad847ddf93d86ef6a7653cfd2e59d139e6e` | unchanged |
| `CHANTER_AGENT_RUNTIME_DURABLE_AGENT_RUN_LEDGER_P0_RESULT_V1.md` | `e2fa266e9be91ab88b6ab0d2c45c473d2bf24f399495199dd46dba6f2e634fbc` | unchanged |
| `CHANTER_AGENT_RUNTIME_GENERIC_UNKNOWN_OUTCOME_RECONCILIATION_P0_RESULT_V1.md` | `a85e52aed202ec85650b51c826b75c635901c2dbff0692fe9b3c20ef44d4251c` | unchanged |
| `CHANTER_AGENT_RUNTIME_DURABLE_END_TO_END_MISSION_PROOF_P0_RESULT_V1.md` | `da46a431eb2c6f3bbe1bfc8ffa9f70046bd8458e62cb8b5512e8461bc14c7f25` | unchanged |

## Measured Side Effects

- Adapter/provider executions against real external systems: 0 (all adapters are test fixtures)
- External messages, publishing, deployment, or remote resource changes: 0
- Pushes: 0
- Deploy/publish: not performed

## Limitations and Risks

1. **Approval expiry is absent.** The observation status is `approved | rejected` only.
   `src/temporalAuthority.ts` already defines `approvalExpiresAt` and `approval_expired`,
   but it is **not** wired into this seam. A stale approval is honored indefinitely as long
   as HEAD, repository identity, and clean state still match.
2. **TOCTOU beyond the decision point.** See "Guarantee Boundary" above.
3. **Approval authenticity.** Runtime binds an immutable approval observation but cannot
   prove Operator or SafeCommit issued it. Any writer to the state directory can author one.
4. **Integrity boundary.** Hashes are unkeyed SHA-256: they detect corruption and accidental
   mutation, not an attacker who can rewrite and rehash the state directory. The boundary is
   filesystem permissions (`0o600` files, `0o700` directories where honored).
5. **Filesystem boundary.** Exclusive publication relies on same-volume local hard links.
6. **Ignored files are refusals.** `--ignored=matching` means `!!` entries block execution.
   A real product checkout with build output present will refuse until it is clean.
7. **Cross-repository sequencing.** The breaking change above is not yet reflected in any
   consumer repository.

## Exact Recommended Next Slice

**CHANTER OS — Approval Expiry and Consumer Migration P0-B**

1. Add `expiresAt` to the checkpoint manifest and `expired` to the observation status, fold
   both into the binding hash, and add the refusal path plus its evidence code.
2. Prove expiry refusal at the pre-adapter decision point with the same restart and
   cross-process discipline used here.
3. Separately, migrate downstream consumers to supply persisted authority before their
   approval-required actions begin failing closed in production.

Decide explicitly, in a separate mission, whether to pin or lock the checkout for the full
adapter interval. Do not widen into Operator or SafeCommit without an authorized
approval-authority compatibility contract.
