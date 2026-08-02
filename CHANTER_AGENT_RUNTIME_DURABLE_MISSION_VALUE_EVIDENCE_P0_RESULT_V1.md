# CHANTER Agent Runtime — Durable Mission Value Evidence P0 Result V1

- **Verdict**: `PASS`
- **Starting Branch**: `runtime/mission-real-ai-value-observation-p0`
- **Starting HEAD**: `87ace0459d55da372612000dbaa4445bc1d30a69`
- **Ending Branch**: `runtime/durable-mission-value-evidence-p0`
- **Ending HEAD**: `353065e2237cf260c6cccec288e6fe2019b45425`

## Selected Persistence / Evidence Seam

- **Seam**: `RuntimeMissionResult.valueObservation` persisted via `createDurableIdempotencyStore` (`{missionId}.json`).
- **Rationale**:
  `RuntimeMissionResult` is the canonical mission-level result object produced by `executeMission` and stored in the durable cross-process idempotency store (`createDurableIdempotencyStore`). Attaching `MissionRealAIValueObservation` directly to `RuntimeMissionResult` provides a single, deterministic, content-validated persistence path that automatically round-trips through disk storage and execution replays without modifying execution decisions, approval gates, or outcome policies.

## Exact Files Changed

1. `src/missions.ts`
   - Added optional `valueObservation?: MissionRealAIValueObservation | null` to `RuntimeMissionResult`.
   - Added optional `valueFactors?: RealAIValueInput` to `ExecuteMissionOptions`.
   - Updated `finish()` and `replayExisting()` to derive or propagate `valueObservation`.
2. `src/missionValueObservation.ts`
   - Added `attachMissionValueObservation(result, factorsOrObservation)` canonical helper function.
3. `src/index.ts`
   - Re-exported `attachMissionValueObservation`.
4. `tests/durableMissionValueEvidence.test.ts`
   - Added focused end-to-end unit tests covering all required properties and proofs.
5. `CHANTER_AGENT_RUNTIME_DURABLE_MISSION_VALUE_EVIDENCE_P0_RESULT_V1.md`
   - Created this result evidence artifact.

## Exact Durable Representation

```json
{
  "schemaVersion": "runtime-durable-mission-store-v2",
  "kind": "completed",
  "completedAt": "2026-08-02T17:33:00.000Z",
  "binding": {
    "missionId": "mission-001",
    "action": "autoposter.post.schedule",
    "workspaceId": "workspace-1",
    "provider": "tiktok",
    "accountId": "account-1",
    "idempotencyKey": "key-1",
    "payloadHash": "a1b2c3...",
    "downstreamOperationType": "auto_poster:autoposter.post.schedule",
    "approvalAuthorityBindingHash": null
  },
  "result": {
    "missionId": "mission-001",
    "traceId": "trace-001",
    "product": "auto_poster",
    "action": "autoposter.post.schedule",
    "status": "succeeded",
    "output": { "scheduled": true },
    "evidence": null,
    "warnings": [],
    "errors": [],
    "policyDecision": null,
    "approvalDecision": { "required": false, "approved": false, "approvedBy": null },
    "idempotency": { "key": "key-1", "outcome": "first_execution" },
    "startedAt": "2026-08-02T17:32:59.000Z",
    "completedAt": "2026-08-02T17:33:00.000Z",
    "durationMs": 1000,
    "valueObservation": {
      "observationVersion": "mission-real-ai-value-observation/v1",
      "mission": {
        "missionId": "mission-001",
        "traceId": "trace-001",
        "product": "auto_poster",
        "action": "autoposter.post.schedule"
      },
      "value": {
        "version": "real-ai-value/v1",
        "inputFactors": {
          "correctObjective": 0.9,
          "intelligence": 0.8,
          "tools": 0.85,
          "memory": 0.75,
          "context": 0.8,
          "orchestration": 0.9,
          "persistence": 0.85,
          "recovery": 0.8,
          "humanAuthority": 0.95,
          "verification": 0.9,
          "learning": 0.85,
          "cost": 0.2,
          "risk": 0.1,
          "friction": 0.15
        },
        "capability": 0.408,
        "controlledExecution": 0.5814,
        "numerator": 0.1633199112,
        "denominator": 0.003,
        "realAIValue": 54.4399704,
        "primaryBottleneck": "risk"
      },
      "authority": "non-authoritative"
    }
  },
  "digest": "..."
}
```

## Backward-Compatibility Behavior

Durable records created prior to this integration deserialize with `valueObservation: null` (or `undefined`), leaving legacy replay records completely readable and functional.

## Exact End-to-End Proof Path

`terminal mission result (RuntimeMissionResult)` → `Real AI Value observation (MissionRealAIValueObservation via createMissionValueObservation / attachMissionValueObservation / ExecuteMissionOptions)` → `canonical durable record (createDurableIdempotencyStore)` → `reload/replay (getByMissionId / executeMission)` → `exact equivalent observation`.

## Validation Commands and Results

1. `npm run typecheck` — PASS (0 errors)
2. `npm run build` — PASS (tsc clean output)
3. `npm test` — PASS (579 tests passed, 0 failed, 127 suites)

## Known Limitations

- Observation remains strictly non-authoritative (`authority: 'non-authoritative'`) in P0 and does not drive runtime gating, retry, or scheduling logic.

## Final Action Confirmation

- Nothing was pushed, merged, deployed, or published.
