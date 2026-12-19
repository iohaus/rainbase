import { describe, expect, it } from "vitest";
import {
  AddSupportingTasks,
  AsArtifactId,
  AsAttemptId,
  AsMissionId,
  AsMissionRevisionId,
  AsOperationId,
  AsPolicyId,
  AsPropertyId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  BeginExternalOperation,
  BeginTaskAttempt,
  CancelMission,
  ClearMissionBlock,
  ContinueMission,
  FailMission,
  FinalizeMission,
  ForkSuccessorMission,
  HaltMissionBlocked,
  InitializeMission,
  LaunchMission,
  MarkMissionWaiting,
  MarkTaskReady,
  RecordElapsedTime,
  RejectTaskAttempt,
  ResumeFromWaiting,
  SetFinalReport,
  SHA256Hex,
  SuspendMission,
  ValidateMissionConsistency,
  type InitializeMissionInput,
  type Mission,
  type WaitDependency,
} from "../../src/state/index.ts";
import { Apply, At, Code, COORDINATOR, HUMAN, Launched, Property, RunTask } from "../support/pure-mission.ts";
import { RecoveryMissionInput, T1, T2, T3 } from "../support/recovery-fixtures.ts";

const DEPENDENCY: WaitDependency = {
  dependencyId: "sonarqube-analysis",
  source: "sonarcloud",
  reason: "Analysis still queued",
  retryRule: "every 60 s",
  nextCheckMonotonicMs: 60_000,
  observedAtUtc: "2026-12-19T10:00:00.000Z",
};

describe("Mission creation consistency", () => {
  it("rejects missions whose revision, policy, tasks, properties or specifications are inconsistent", () => {
    const base = RecoveryMissionInput();
    const t1 = base.initialTasks[0];
    if (t1 === undefined) throw new Error("fixture has no tasks");
    const cases: readonly [string, InitializeMissionInput, string][] = [
      ["revision of another mission", { ...base, initialRevision: { ...base.initialRevision, missionId: AsMissionId("m-other") } }, "REVISION_MISSION_MISMATCH"],
      ["initial revision with a parent", { ...base, initialRevision: { ...base.initialRevision, parentRevisionId: AsMissionRevisionId("rev-0") } }, "INITIAL_REVISION_HAS_PARENT"],
      ["revision naming another policy", { ...base, initialRevision: { ...base.initialRevision, policyId: AsPolicyId("pol-other") } }, "POLICY_MISMATCH"],
      ["duplicate task id", { ...base, initialTasks: [...base.initialTasks, t1] }, "DUPLICATE_TASK_ID"],
      ["task on an unknown snapshot", { ...base, initialTasks: [{ ...t1, snapshotId: AsSnapshotId("snap-x") }, ...base.initialTasks.slice(1)] }, "UNKNOWN_SNAPSHOT"],
      ["dependency on an undefined task", { ...base, initialTasks: [{ ...t1, dependencies: [AsTaskId("t-missing")] }, ...base.initialTasks.slice(1)] }, "UNDEFINED_DEPENDENCY"],
      ["dependency cycle", { ...base, initialTasks: base.initialTasks.map((task) => (task.taskId === T2 ? { ...task, dependencies: [T3] } : task)) }, "CYCLIC_TASK_GRAPH"],
      ["required task not defined", { ...base, initialRevision: { ...base.initialRevision, requiredTaskIds: [...base.initialRevision.requiredTaskIds, AsTaskId("t-ghost")] } }, "UNDEFINED_REQUIRED_TASK"],
      ["duplicate property", { ...base, initialProperties: [Property("p1"), Property("p1")] }, "DUPLICATE_PROPERTY_ID"],
      ["property from another revision", { ...base, initialProperties: [Property("p1", { createdInRevision: AsMissionRevisionId("rev-2") })] }, "PROPERTY_REVISION_MISMATCH"],
      ["property that starts supported", { ...base, initialProperties: [Property("p1", { status: "supported" })] }, "UNSUPPORTED_INITIAL_STATUS"],
      ["required property not defined", { ...base, initialRevision: { ...base.initialRevision, requiredPropertyIds: [AsPropertyId("p-ghost")] } }, "UNDEFINED_REQUIRED_PROPERTY"],
    ];
    for (const [label, input, code] of cases) {
      expect(Code(InitializeMission(input, HUMAN, At(0))), label).toBe(code);
    }
    expect(Code(InitializeMission(base, HUMAN, At(0)))).toBe("ok");
  });
});

describe("Mission control transitions", () => {
  it("moves through pause, block and cancellation only from the states that allow them", () => {
    const created = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
    expect(Code(SuspendMission(created, "too early", HUMAN, At(1)))).toBe("INVALID_MISSION_STATUS");
    expect(Code(HaltMissionBlocked(created, "too early", COORDINATOR, At(1)))).toBe("INVALID_MISSION_STATUS");
    const running = Apply(LaunchMission(created, HUMAN, At(1)));
    expect(Code(LaunchMission(running, HUMAN, At(2)))).toBe("INVALID_MISSION_STATUS");

    const paused = Apply(SuspendMission(running, "operator pause", HUMAN, At(3)));
    expect(paused.status).toBe("paused");
    expect(Code(SuspendMission(paused, "again", HUMAN, At(4)))).toBe("INVALID_MISSION_STATUS");
    const resumed = Apply(ContinueMission(paused, HUMAN, At(5)));
    expect(resumed.status).toBe("running");
    expect(Code(ContinueMission(resumed, HUMAN, At(6)))).toBe("INVALID_MISSION_STATUS");

    const blocked = Apply(HaltMissionBlocked(resumed, "artifact store unreachable", COORDINATOR, At(7)));
    expect(blocked).toMatchObject({ status: "blocked", blockReason: "artifact store unreachable" });
    const awaitingHuman: Mission = { ...blocked, needsHumanDecision: true };
    expect(Code(ClearMissionBlock(awaitingHuman, "looks fine", HUMAN, At(8)))).toBe("HUMAN_DECISION_PENDING");
    const cleared = Apply(ClearMissionBlock(blocked, "store reachable again", HUMAN, At(8)));
    expect(cleared).toMatchObject({ status: "running", blockReason: null });
    expect(Code(ClearMissionBlock(cleared, "nothing to clear", HUMAN, At(9)))).toBe("INVALID_MISSION_STATUS");

    const cancelled = Apply(CancelMission(cleared, "objective withdrawn", HUMAN, At(10)));
    expect(cancelled.status).toBe("cancelled");
    expect(Code(CancelMission(cancelled, "again", HUMAN, At(11)))).toBe("MISSION_ALREADY_FINISHED");
    expect(Code(FailMission(cancelled, "too late", COORDINATOR, At(11)))).toBe("MISSION_ALREADY_FINISHED");
    expect(Code(LaunchMission(cancelled, HUMAN, At(11)))).toBe("INVALID_MISSION_STATUS");
    expect(Apply(FailMission(Launched(), "unrecoverable checker failure", COORDINATOR, At(12))).status).toBe("failed");
  });

  it("waits only on a declared dependency while no required task is schedulable, and returns to waiting after an unblock", () => {
    let mission = RunTask(Launched(), T1, 10);
    mission = Apply(MarkTaskReady(mission, T2, COORDINATOR, At(20)));
    expect(Code(MarkMissionWaiting(mission, DEPENDENCY, COORDINATOR, At(21)))).toBe("READY_TASK_EXISTS");
    mission = Apply(BeginTaskAttempt(mission, { taskId: T2, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("a2"), leaseDurationMs: 60_000, inputDigest: SHA256Hex("t2") }, COORDINATOR, At(22)));
    expect(Code(MarkMissionWaiting(mission, { ...DEPENDENCY, source: " " }, COORDINATOR, At(23)))).toBe("INVALID_WAIT_DEPENDENCY");
    const waiting = Apply(MarkMissionWaiting(mission, DEPENDENCY, COORDINATOR, At(24)));
    expect(waiting).toMatchObject({ status: "waiting", waitingOn: DEPENDENCY });
    expect(Code(MarkMissionWaiting(waiting, DEPENDENCY, COORDINATOR, At(25)))).toBe("INVALID_MISSION_STATUS");

    const blockedWhileWaiting = Apply(HaltMissionBlocked(waiting, "provider outage", COORDINATOR, At(26)));
    expect(Apply(ClearMissionBlock(blockedWhileWaiting, "provider back", HUMAN, At(27))).status).toBe("waiting");

    const resumed = Apply(ResumeFromWaiting(waiting, "analysis finished", COORDINATOR, At(28)));
    expect(resumed.status).toBe("running");
    expect(Code(ResumeFromWaiting(resumed, "not waiting", COORDINATOR, At(29)))).toBe("INVALID_MISSION_STATUS");

    expect(ValidateMissionConsistency(resumed)).toEqual([]);
  });
});

describe("Mission completion", () => {
  it("completes only when required work is finished, nothing is in flight or unsettled, and a durable report is attached", () => {
    let mission = Launched();
    expect(Code(FinalizeMission(mission, COORDINATOR, At(5)))).toBe("REQUIRED_TASKS_INCOMPLETE");
    for (const [index, taskId] of [T1, T2, T3].entries()) {
      mission = RunTask(mission, taskId, 10 + index * 10);
    }
    expect(Code(FinalizeMission(mission, COORDINATOR, At(50)))).toBe("MISSING_FINAL_REPORT");
    expect(Code(SetFinalReport(mission, AsArtifactId("x-unknown"), COORDINATOR, At(51)))).toBe("REPORT_ARTIFACT_NOT_DURABLE");
    mission = Apply(SetFinalReport(mission, AsArtifactId("x-t1"), COORDINATOR, At(52)));
    const completed = Apply(FinalizeMission(mission, COORDINATOR, At(53)));
    expect(completed.status).toBe("completed");
    expect(ValidateMissionConsistency(completed)).toEqual([]);
    expect(Code(FinalizeMission(completed, COORDINATOR, At(54)))).toBe("INVALID_MISSION_STATUS");
  });

  it("refuses completion while a required property is still open", () => {
    const base = RecoveryMissionInput();
    let mission = Launched({ ...base, initialProperties: [Property("p1")], initialRevision: { ...base.initialRevision, requiredPropertyIds: [AsPropertyId("p1")] } });
    for (const [index, taskId] of [T1, T2, T3].entries()) {
      mission = RunTask(mission, taskId, 10 + index * 10);
    }
    mission = Apply(SetFinalReport(mission, AsArtifactId("x-t1"), COORDINATOR, At(50)));
    expect(Code(FinalizeMission(mission, COORDINATOR, At(51)))).toBe("PROPERTIES_UNRESOLVED");
  });

  it("refuses completion while a supporting attempt is still running", () => {
    const created = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
    const support = RecoveryMissionInput().initialTasks[0];
    if (support === undefined) throw new Error("fixture has no tasks");
    let mission = Apply(AddSupportingTasks(created, [{ ...support, taskId: AsTaskId("s1"), taskKey: SHA256Hex("s1"), contractVersion: "s1" }], COORDINATOR, At(1)));
    mission = Apply(LaunchMission(mission, HUMAN, At(2)));
    for (const [index, taskId] of [T1, T2, T3].entries()) {
      mission = RunTask(mission, taskId, 10 + index * 10);
    }
    mission = Apply(MarkTaskReady(mission, AsTaskId("s1"), COORDINATOR, At(50)));
    mission = Apply(BeginTaskAttempt(mission, { taskId: AsTaskId("s1"), workerId: AsWorkerId("w1"), attemptId: AsAttemptId("a-s1"), leaseDurationMs: 60_000, inputDigest: SHA256Hex("s1") }, COORDINATOR, At(51)));
    mission = Apply(SetFinalReport(mission, AsArtifactId("x-t1"), COORDINATOR, At(52)));
    expect(Code(FinalizeMission(mission, COORDINATOR, At(53)))).toBe("ATTEMPTS_IN_FLIGHT");
  });

  it("refuses completion while a required task's external operation is unsettled, even after the task was rejected", () => {
    let mission = RunTask(RunTask(Launched(), T1, 10), T2, 20);
    mission = Apply(MarkTaskReady(mission, T3, COORDINATOR, At(30)));
    mission = Apply(BeginTaskAttempt(mission, { taskId: T3, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("a3"), leaseDurationMs: 60_000, inputDigest: SHA256Hex("t3") }, COORDINATOR, At(31)));
    const key = SHA256Hex("write");
    mission = Apply(
      BeginExternalOperation(
        mission,
        { operationId: AsOperationId("op-3"), operationKey: key, taskId: T3, attemptId: AsAttemptId("a3"), kind: "write@1", externalSystem: "remote", requestDigest: key, idempotencyKey: key, appliesOnce: true },
        COORDINATOR,
        At(32),
      ),
    );
    mission = Apply(RejectTaskAttempt(mission, T3, AsAttemptId("a3"), "task cannot succeed", true, COORDINATOR, At(33)));
    mission = Apply(SetFinalReport(mission, AsArtifactId("x-t1"), COORDINATOR, At(34)));
    expect(Code(FinalizeMission(mission, COORDINATOR, At(35)))).toBe("UNSETTLED_EXTERNAL_OPERATIONS");
  });
});

describe("Elapsed time accounting", () => {
  it("accumulates monotonic time only, ignoring wall-clock jumps, and refuses regressions and foreign clocks", () => {
    let mission = Launched();
    const origin = mission.session.lastMonotonicMs;
    const startTotal = mission.session.totalElapsedMs;
    const startContinuous = mission.session.continuousActiveMs;
    mission = Apply(RecordElapsedTime(mission, COORDINATOR, At(origin + 1_000, "proc-a", "2026-12-19T10:00:01.000Z")));
    mission = Apply(RecordElapsedTime(mission, COORDINATOR, At(origin + 2_000, "proc-a", "2030-01-01T00:00:00.000Z")));
    expect(mission.session.totalElapsedMs - startTotal).toBe(2_000);
    expect(mission.session.continuousActiveMs - startContinuous).toBe(2_000);
    expect(Code(RecordElapsedTime(mission, COORDINATOR, At(origin + 2_000)))).toBe("NO_MONOTONIC_ADVANCE");
    expect(Code(RecordElapsedTime(mission, COORDINATOR, At(origin + 1_500)))).toBe("MONOTONIC_REGRESSION");
    expect(Code(RecordElapsedTime(mission, COORDINATOR, At(origin + 3_000, "proc-b")))).toBe("INCARNATION_MISMATCH");
    expect(Code(RecordElapsedTime(mission, COORDINATOR, { ...At(origin + 3_000), clockSource: "other.clock" }))).toBe("CLOCK_SOURCE_MISMATCH");
  });
});

describe("Successor missions", () => {
  it("forks only from a finished mission and imports only artifacts that are durable there", () => {
    let predecessor = RunTask(Launched(), T1, 10);
    const input = { ...RecoveryMissionInput(), missionId: AsMissionId("m-successor"), initialRevision: { ...RecoveryMissionInput().initialRevision, missionId: AsMissionId("m-successor") } };
    expect(Code(ForkSuccessorMission(predecessor, input, "continue investigation", HUMAN, At(30)))).toBe("PREDECESSOR_NOT_TERMINAL");
    predecessor = Apply(CancelMission(predecessor, "superseded", HUMAN, At(31)));
    const imported = predecessor.artifacts["x-t1"];
    if (imported === undefined) throw new Error("missing artifact");
    const fake = { ...imported, artifactId: AsArtifactId("x-not-there") };
    expect(Code(ForkSuccessorMission(predecessor, { ...input, importedArtifacts: [fake] }, "basis", HUMAN, At(32)))).toBe("IMPORTED_ARTIFACT_NOT_IN_PREDECESSOR");
    const successor = Apply(ForkSuccessorMission(predecessor, { ...input, importedArtifacts: [imported] }, "continue with prior evidence", HUMAN, At(33)));
    expect(successor.predecessor).toEqual({ predecessorMissionId: predecessor.missionId, importedArtifactIds: ["x-t1"], basis: "continue with prior evidence" });
    expect(successor.artifacts["x-t1"]?.status).toBe("durable");
    expect(successor.approvals).toEqual({});
  });
});
