import { describe, expect, it } from "vitest";
import {
  AsApprovalRequestId,
  AsArtifactId,
  AsAttemptId,
  AsMissionRevisionId,
  AsOperationId,
  AsPolicyId,
  AsPropertyId,
  AsSpecId,
  AsTaskId,
  AsVerificationId,
  AsWorkerId,
  BeginTaskAttempt,
  MarkTaskReady,
  SHA256Hex,
  ValidateMissionConsistency,
  type ExternalOperationRecord,
  type Mission,
  type VerificationRecord,
} from "../../src/state/index.ts";
import { Apply, At, COORDINATOR, Launched, RunTask } from "../support/pure-mission.ts";
import { T1, T2, T3 } from "../support/recovery-fixtures.ts";

function Present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("fixture record missing");
  return value;
}

function Healthy(): Mission {
  let mission = RunTask(RunTask(Launched(), T1, 10), T2, 20);
  mission = Apply(MarkTaskReady(mission, T3, COORDINATOR, At(30)));
  mission = Apply(
    BeginTaskAttempt(mission, { taskId: T3, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("a3"), leaseDurationMs: 60_000, inputDigest: SHA256Hex("t3") }, COORDINATOR, At(31)),
  );
  const verification: VerificationRecord = {
    verificationId: AsVerificationId("v1"),
    createdInRevision: mission.currentRevisionId,
    propertyId: AsPropertyId("p1"),
    snapshotId: Present(mission.tasks[T1]).snapshotId,
    specId: AsSpecId("spec-1"),
    checker: "tlc",
    toolVersion: "2.19",
    configDigest: SHA256Hex("cfg"),
    inputDigests: [SHA256Hex("spec")],
    status: "pass",
    completedCleanly: true,
    outputValid: true,
    inputsMatched: true,
    rawOutputArtifactId: AsArtifactId("x-t1"),
    counterexampleArtifactId: null,
    startedAtUtc: "2026-12-19T10:00:00.000Z",
    endedAtUtc: "2026-12-19T10:00:05.000Z",
  };
  return { ...mission, verifications: { v1: verification } };
}

function Operation(id: string, status: ExternalOperationRecord["status"]): ExternalOperationRecord {
  const key = SHA256Hex("one logical write");
  return {
    operationId: AsOperationId(id),
    operationKey: key,
    taskId: T3,
    attemptId: AsAttemptId("a3"),
    kind: "write@1",
    externalSystem: "remote",
    requestDigest: key,
    idempotencyKey: key,
    requestArgs: null,
    status,
    receiptDigest: null,
    note: null,
  };
}

function With<K extends keyof Mission>(mission: Mission, key: K, value: Mission[K]): Mission {
  return { ...mission, [key]: value };
}

function Rules(mission: Mission): readonly string[] {
  return ValidateMissionConsistency(mission).map((violation) => violation.rule);
}

describe("Mission consistency checks", () => {
  it("accept a healthy mission with committed work, a live attempt and a valid verification", () => {
    expect(Rules(Healthy())).toEqual([]);
  });

  it("allow one unsettled operation per logical key, alongside settled attempts at the same key", () => {
    const base = Healthy();
    const history = { "op-a": Operation("op-a", "failed"), "op-b": Operation("op-b", "reconciled"), "op-c": Operation("op-c", "requested") };
    expect(Rules(With(base, "externalOperations", history))).toEqual([]);
  });

  it("detect each kind of corrupted state that must never be committed or loaded", () => {
    const base = Healthy();
    const task = (id: string) => Present(base.tasks[id]);
    const revision = base.revisions[base.currentRevisionId];
    const lease = task("t3").activeLease;
    const verification = base.verifications["v1"];
    if (revision === undefined || lease === null || verification === undefined) throw new Error("fixture incomplete");
    const cases: readonly [string, Mission][] = [
      ["missing_active_revision", With(base, "currentRevisionId", AsMissionRevisionId("rev-missing"))],
      ["missing_active_policy", With(base, "revisions", { ...base.revisions, [base.currentRevisionId]: { ...revision, policyId: AsPolicyId("pol-missing") } })],
      ["dependency_cycle", With(base, "tasks", { ...base.tasks, t2: { ...task("t2"), dependencies: [T3] } })],
      ["dependency_not_committed", With(base, "tasks", { ...base.tasks, t2: { ...task("t2"), status: "ready", committedArtifactId: null } })],
      ["committed_task_missing_durable_artifact", With(base, "artifacts", { ...base.artifacts, "x-t1": { ...Present(base.artifacts["x-t1"]), status: "rejected" } })],
      ["duplicate_committed_attempt", With(base, "attempts", { ...base.attempts, "a-t1-copy": { ...Present(base.attempts["a-t1"]), attemptId: AsAttemptId("a-t1-copy") } })],
      ["lease_fence_exceeds_counter", With(base, "tasks", { ...base.tasks, t3: { ...task("t3"), activeLease: { ...lease, fence: task("t3").fenceCounter + 1 } } })],
      ["orphan_lease", With(base, "tasks", { ...base.tasks, t3: { ...task("t3"), activeLease: { ...lease, workerId: AsWorkerId("w-ghost") } } })],
      ["event_sequence_gap", With(base, "events", [...base.events.slice(0, 3), ...base.events.slice(4)])],
      ["unsupported_verification_pass", With(base, "verifications", { v1: { ...verification, inputsMatched: false } })],
      ["verification_artifact_not_durable", With(base, "verifications", { v1: { ...verification, rawOutputArtifactId: AsArtifactId("x-missing") } })],
      ["incomplete_mission_finalized", With(base, "status", "completed")],
      ["inactive_session_nonzero_uptime", With(base, "session", { ...base.session, active: false, continuousActiveMs: 5 })],
      ["undefined_required_task", With(base, "revisions", { ...base.revisions, [base.currentRevisionId]: { ...revision, requiredTaskIds: [...revision.requiredTaskIds, AsTaskId("t-ghost")] } })],
      ["undefined_required_property", With(base, "revisions", { ...base.revisions, [base.currentRevisionId]: { ...revision, requiredPropertyIds: [AsPropertyId("p-ghost")] } })],
      ["attempt_revision_mismatch", With(base, "attempts", { ...base.attempts, a3: { ...Present(base.attempts["a3"]), createdInRevision: AsMissionRevisionId("rev-old") } })],
      ["artifact_revision_mismatch", With(base, "artifacts", { ...base.artifacts, "x-t2": { ...Present(base.artifacts["x-t2"]), createdInRevision: AsMissionRevisionId("rev-old") } })],
      [
        "approval_document_mismatch",
        With(base, "approvalRequests", {
          "req-x": {
            requestId: AsApprovalRequestId("req-x"),
            missionId: base.missionId,
            revisionId: base.currentRevisionId,
            requestedBy: COORDINATOR,
            actionKind: "mission_revision",
            scopeDigest: SHA256Hex("what the human was told"),
            scopeDocument: { revision: "something else" },
            targetRefs: ["rev-2"],
            rationale: "tampered",
            blocking: false,
            singleUse: true,
            createdAtUtc: "2026-12-19T10:00:00.000Z",
            expiresAtUtc: null,
          },
        }),
      ],
      ["duplicate_unsettled_operation_key", With(base, "externalOperations", { "op-a": Operation("op-a", "requested"), "op-b": Operation("op-b", "unknown") })],
    ];
    for (const [rule, corrupted] of cases) {
      expect(Rules(corrupted), rule).toContain(rule);
    }
  });
});
