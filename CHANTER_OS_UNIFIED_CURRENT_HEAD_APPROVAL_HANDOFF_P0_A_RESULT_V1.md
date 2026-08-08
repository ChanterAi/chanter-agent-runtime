# CHANTER OS — Unified Current-Head Approval Handoff P0-A Result V1

## Verdict

**PASS**

The persisted approval checkpoint authority prerequisite is complete. Approval expiry — the
single gap that held the previous revision of this artifact at PARTIAL — is now wired into
the same canonical persisted authority decision and proven through the real execution path:
a durable store, a real durable claim, the synchronous pre-adapter guard, and real child
processes. Every required validation succeeds.

Revision history of this artifact, so no reader is misled by a superseded claim:

| Revision | Verdict | Why |
| --- | --- | --- |
| V1 initial | PARTIAL | No persisted approval seam existed to extend |
| V1 rev 2 (`244c93f`) | PARTIAL | Seam implemented and proven; approval expiry absent |
| V1 rev 3 (this) | **PASS** | Approval expiry wired into the canonical decision and proven |

## Repository and Branch

- Repository: `C:\Users\IT\OneDrive\Desktop\CHANTER\apps\chanter-agent-runtime`
- Branch: `os/persisted-approval-checkpoint-authority-p0-0`
- Remote: `origin` → `https://github.com/chanterAi/chanter-agent-runtime.git`
- Branch upstream: **none configured** (`git rev-parse @{u}` exits 128)
- Base commit: `df3b85efaf60a8f45c06d9d229c65984463f10f9`
- Seam commit: `244c93f7feeb26f8ee2973e04d5db1e061f35b76`
  (`feat(runtime): bind approval handoff to current head`)
- Artifact commit: `a88d9a8d4f51bc2b6eea31feab49875349f0e647`
- **Approval-expiry task — starting HEAD:** `a88d9a8d4f51bc2b6eea31feab49875349f0e647`
- **Approval-expiry task — implementation commit:** `28d45d443a0be1063e83c8ef5c6919827ec01b12`
  (`feat(runtime): fail closed on expired approval authority`) — this is the final **code**
  state of the task; every validation result below was measured at this tree.
- **Approval-expiry task — ending branch HEAD:** the `docs(runtime): record approval expiry
  commit sha in result artifact` commits that follow `28d45d4`. They change only this
  artifact, never source or tests, because a file cannot contain the hash of the commit that
  writes it.
- Push status: **nothing pushed**

## Does the Prerequisite Now Earn PASS?

**Yes.** The prerequisite's acceptance criteria were the eight listed by the original P0-A
artifact. Criterion 1 required the approval observation to carry
`status/rejection/expiry`; expiry was the sole outstanding item and is now present,
hash-bound, and enforced. Every other criterion was already met at `244c93f` and remains
proven — 271/271 on the affected regression bundle and 540/540 overall, with no test
skipped or marked todo.

The claim is scoped honestly: expiry is proven **through the real persisted
execution-authority path** — a durable filesystem store, a real durable claim, the
synchronous guard immediately before `adapter_started`, and real child processes across a
restart — not through a test-side wrapper or a mocked clock reading. The one deliberate
limit on the claim is that expiry is opt-in per approval (see Limitations 1).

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
`checkpointManifestHash`, `observedAt`, `observationHash`, and the optional
`approvalExpiresAt`.

`approvalExpiresAt` is **absent rather than null** when an approval carries no temporal
bound. That choice is deliberate: `canonicalizeApprovalAuthorityJson` sorts keys and omits
absent ones, so an unbounded observation hashes byte-identically to one written before the
field existed, and every pre-existing `observationHash` and immutability proof stays valid.
It follows the precedent already set by `approvalAuthority` in `missionRunLedger.ts` and
`approvalAuthorityBindingHash` in `missionReconciliation.ts`. Validation is fail-closed: a
present expiry must be a canonical UTC-millisecond instant and **strictly later than
`observedAt`**, mirroring `validateTemporalAuthorizationV1`'s `approvalExpiresAt >
approvedAt` rule.

Expiry needs no separate tamper protection. `createApprovalAuthorityBindingHash` hashes
`checkpointManifestHash` + `approvalObservationHash`, and `observationHash` covers
`approvalExpiresAt`, so a mutated expiry changes the observation hash, therefore the
authority binding hash, therefore the replay binding and the durable claim.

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

## Expiration Boundary Semantics

**Chosen boundary: the half-open interval `[observedAt, approvalExpiresAt)`. The expiry
instant itself is already expired.**

This was not chosen freely — it is the repository's existing rule, adopted so Runtime has
one temporal boundary rather than two. Evidence:

| Source | Repository truth |
| --- | --- |
| `src/temporalAuthority.ts:743` | `if (evaluatedMs >= Date.parse(authorization.approvalExpiresAt)) return ineligible(context, 'approval_expired');` |
| `tests/temporalAuthority.test.ts` | Existing test `treats approval expiry as an exact now >= boundary`: `10:44:59.999Z` eligible, `10:45:00.000Z` expired, `10:45:00.001Z` expired |
| `src/temporalAuthority.ts:471-478` | `approvalExpiresAt` must be strictly later than `approvedAt`, so a zero-width validity window is a contract violation, never a live approval |

| Instant relative to `approvalExpiresAt` | Verdict |
| --- | --- |
| Strictly before (`−1 ms`) | Valid — execution may proceed |
| Exactly at the boundary | **Expired — refused** |
| After (`+1 ms`) | Expired — refused |
| No `approvalExpiresAt` present | No temporal bound; never expires |

The last row matches `evaluateTemporalEligibilityV1`, which evaluates no expiry when the
authorization is absent.

`isRuntimeApprovalObservationExpired` in `src/approvalCheckpointAuthority.ts` is the single
decision function; there is deliberately no second expiry rule anywhere in the path. The
test `uses the repository half-open expiry boundary and agrees with temporal authority`
asserts both surfaces reach the same verdict at all three instants, so the two can never
drift apart silently.

## State Transition Produced When Expiry Refuses Execution

No new terminal or retry state was invented. Expiry reuses the existing refusal semantics
exactly:

**Pre-claim (approval already expired when the resume begins)** — mirrors the existing
`rejected` pre-claim path: no claim is acquired, result `denied` with
`RUNTIME_APPROVAL_EXPIRED`, and `approvalDecision.approved` is forced to `false` with
`authority.state = 'refused'` even though the persisted observation's own status is
`approved`.

**At the guard (approval expires after the claim is held)** — the authoritative path,
identical to every other guard refusal:

```text
claim_acquired
  -> approval_authority_refused   (evidence code APPROVAL_EXPIRED, refusalSignature = evidenceHash)
  -> refused                      (exact claim retired via retireClaim, state 'active')
```

Result status is `validation_failed` with `RUNTIME_APPROVAL_EXPIRED`; the run ends in state
`refused`; the adapter is never entered. The pre-claim/`denied` versus guard/`validation_failed`
asymmetry is pre-existing repository behavior for rejection, reused rather than changed.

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
| Approved and not expired → accepted | PASS | `executes an approved authority that has not expired` |
| Expired before resume → refused | PASS | `refuses a resume whose approval expired, exactly at the boundary and after it` |
| Expired exactly at the boundary → refused | PASS | same test, first iteration (`2026-08-01T01:00:00.000Z`) |
| Expires between checkpoint creation and guarded execution → refused | PASS | `refuses at the guard when the approval expires after the claim is held` |
| Restart/resume after expiration → refused | PASS | `cannot revive an expired approval across a real process restart` (two real child processes, no effect file) |
| Expiry boundary matches repository temporal authority | PASS | `uses the repository half-open expiry boundary and agrees with temporal authority` |
| Expiry is tamper-evident and hash-bound | PASS | `binds expiry into the observation hash without disturbing unbounded records` |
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

### Work completed in the approval-expiry task (`a88d9a8` → `28d45d443a0be1063e83c8ef5c6919827ec01b12`)

Bounded to closing the expiry gap; no consumer migration, contract redesign, or unrelated
refactor was performed.

1. `approvalExpiresAt` added to `RuntimeApprovalObservation` as an optional, hash-bound,
   fail-closed-validated field, with an optional-field mechanism added to
   `validateExactFields` so absent stays byte-identical.
2. `isRuntimeApprovalObservationExpired` added as the single expiry decision function.
3. `APPROVAL_EXPIRED` added to `ApprovalAuthorityErrorCode`,
   `RuntimeApprovalAuthorityRefusalCode`, and the `REFUSAL_CODES` set, so refusal evidence is
   content-addressed exactly like every other guard refusal.
4. `ExecuteMissionOptions.clock?: TemporalClock` added, defaulting to `SystemTemporalClock`.
   The clock is used **only** for the expiry decision; `startedAt` and duration measurement
   were deliberately left untouched to avoid unrelated behavioral change.
5. Expiry evaluated at the authoritative pre-adapter guard, and — using the same function —
   at the pre-claim resume so an already-expired approval never takes execution authority.
6. One implementation defect found and fixed by its own test: the pre-claim expiry refusal
   initially still reported `approvalDecision.approved === true`, because the persisted
   observation's status is `approved`. An expired approval now reports `approved: false`
   with `authority.state = 'refused'`.

Test fixtures gained deterministic time: `createApprovalAuthorityHarness` accepts a clock and
an `approvalExpiresAt`, and `approvalAuthorityWorker` accepts an `evaluationInstant` so the
cross-process restart proof uses `FakeTemporalClock` rather than wall-clock timing. No expiry
test sleeps or depends on real elapsed time.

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

### Approval-expiry task (final, at `28d45d443a0be1063e83c8ef5c6919827ec01b12`)

| Command | Exit code | Result |
| --- | --- | --- |
| `npm run typecheck` | 0 | PASS |
| `npm run build` | 0 | PASS |
| `node --test dist/tests/approvalCheckpointAuthority.test.js` — run 1 of 3 | 0 | PASS; 50 tests, 50 passed, 0 failed |
| run 2 of 3 | 0 | PASS; 50 tests, 50 passed, 0 failed |
| run 3 of 3 | 0 | PASS; 50 tests, 50 passed, 0 failed |
| Directly affected regression bundle (9 files: `missions`, `durableIdempotencyStore`, `durableMissionRunLedger`, `durableMissionReconciliation`, `durableEndToEndMissionProof`, `adapters/autoPosterMissionAdapter`, `adapters/loopGovernorMissionAdapter`, `approvalGates`, `temporalAuthority`) | 0 | PASS; 271 tests, 60 suites, 271 passed, 0 failed |
| `npm test` (full repository suite) | 0 | PASS; 540 tests, 123 suites, 540 passed, 0 failed, 0 skipped, 0 todo; 200.675 s |
| `git diff --check` | 0 | PASS |

Lint: **not applicable** — `package.json` defines only `typecheck`, `test`, `build`, and
`clean`; there is no lint script or lint configuration in this repository.

Test-count arithmetic, so nothing is hidden: 476 at base `df3b85e` → 534 at `244c93f`
(seam, +58) → **540** at this commit (+6 expiry proofs). The regression bundle stayed at
exactly 271, confirming the expiry change added no test to those suites and broke none.

No failure outside this diff was observed, so no unrelated failure was fixed. One failure
*inside* this diff was observed and fixed (the `approved: true` defect described above); it
was caught by a new test rather than by inspection.

### Seam commit `244c93f` (recorded for completeness)

| Command | Result |
| --- | --- |
| `npm run typecheck` / `npm run build` | PASS, exit 0 |
| Focused suite ×3 | PASS, exit 0; 44 tests each |
| Regression bundle | PASS, exit 0; 271 tests, 60 suites |
| `npm test` | PASS, exit 0; 534 tests, 123 suites |

## Changed Files

### Approval-expiry task (`a88d9a8` → `28d45d443a0be1063e83c8ef5c6919827ec01b12`)

6 files, **+385 / −7**. No file outside `chanter-agent-runtime` was touched.

| File | Change |
| --- | --- |
| `src/approvalCheckpointAuthority.ts` | Optional `approvalExpiresAt`, `isRuntimeApprovalObservationExpired`, `APPROVAL_EXPIRED` code, optional-field validation |
| `src/missions.ts` | `clock` option, expiry evaluated at the guard and at pre-claim resume |
| `src/index.ts` | Exports `isRuntimeApprovalObservationExpired` |
| `tests/approvalCheckpointAuthority.test.ts` | Six expiry proofs |
| `tests/fixtures/approvalAuthorityHarness.ts` | Injectable clock and `approvalExpiresAt` |
| `tests/fixtures/approvalAuthorityWorker.ts` | `evaluationInstant` for deterministic cross-process expiry |

Plus this artifact.

### Seam commit `244c93f` (recorded for completeness)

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
- Files changed outside `apps/chanter-agent-runtime`: 0
- Consumer repositories modified: 0
- Production state modified: none
- Pushes: 0
- Merges: 0
- Deploy/publish: not performed

## Limitations and Risks

1. **Expiry is opt-in per approval, not mandatory.** `approvalExpiresAt` is an optional
   observation field; an approval published without it carries no temporal bound and never
   expires. This matches `evaluateTemporalEligibilityV1`, which evaluates no expiry when the
   authorization is absent, and it is what preserves every pre-existing observation hash.
   Whether Runtime should *require* every approval to carry an expiry is a policy decision,
   not a contract defect, and it belongs with consumer migration — a consumer that omits
   `approvalExpiresAt` gets exactly the unbounded behavior that shipped before this change.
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

## Remaining Cross-Repository Migration Work

**Not started in this task, by instruction.** The prerequisite is complete inside
`chanter-agent-runtime`; nothing outside it was touched. What remains:

1. **Operator, AutoPoster, and Loop Governor integrations** that execute approval-required
   actions must be migrated to supply `approvalAuthority`, a durable claim-capable store, a
   run ledger, and a nonblank idempotency key. Until then those paths fail closed with
   `RUNTIME_APPROVAL_PERSISTED_AUTHORITY_REQUIRED`. This is a breaking change and must be
   sequenced before any consumer ships against this Runtime.
2. **Approval issuance** must decide, per product, whether to set `approvalExpiresAt` and to
   what horizon. Omitting it preserves today's unbounded behavior.
3. **Approval authenticity** still has no cross-repository contract: Runtime binds an
   immutable observation but cannot prove Operator or SafeCommit issued it.

Each needs its own authorized mission. Also decide separately whether to pin or lock the
checkout for the full adapter interval (see Guarantee Boundary).

## Unresolved Blockers and Risks

**Blockers: none.** No required validation failed, and no work was left incomplete inside the
declared scope.

Risks are the seven listed under Limitations. The two that most affect a reader deciding
whether to ship: expiry is opt-in per approval (Limitation 1), and the guarantee is exact at
the pre-adapter decision point rather than across the adapter interval (Limitation 2).
