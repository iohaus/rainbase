import { describe, expect, it } from "vitest";
import {
  AddSupportingTasks,
  AsArtifactId,
  AsAttemptId,
  AsMissionRevisionId,
  AsOperationId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  BeginExternalOperation,
  BeginTaskAttempt,
  ClearTaskBlock,
  CommitTaskOutcome,
  ComputeTaskKey,
  ExtendTaskLease,
  FinalizeArtifact,
  InitializeMission,
  InterruptTaskAttempt,
  LaunchMission,
  MarkTaskReady,
  ReclaimExpiredLease,
  RecordStagedArtifact,
  RejectTaskAttempt,
  SHA256Hex,
  SettleExternalOperation,
  SuspendMission,
  ValidateMissionConsistency,
  VerifyAttemptOutput,
  type Actor,
  type ClockReading,
  type Mission,
  type MissionChange,
  type Result,
  type TaskDefinition,
  type TaskId,
} from "../../src/state/index.ts";
import { RECOVERY_MISSION_ID, RecoveryMissionInput, T1, T2, T3 } from "../support/recovery-fixtures.ts";

const HUMAN: Actor = { actorId: "operator-1", role: "human" };
const COORDINATOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };
const LEASE_MS = 1_000;

function At(monotonicMs: number, incarnation = "proc-a"): ClockReading {
  return { monotonicMs, wallClockUtc: "2026-12-19T10:00:00.000Z", clockSource: "test.monotonic", processIncarnation: AsProcessIncarnationId(incarnation) };
}

function Apply(result: Result<MissionChange>): Mission {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.mission;
}

function Code(result: Result<unknown>): string {
  return result.ok ? "ok" : result.error.code;
}

function Running(): Mission {
  let mission = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
  mission = Apply(LaunchMission(mission, HUMAN, At(1)));
  mission = Apply(MarkTaskReady(mission, T1, COORDINATOR, At(2)));
  return Apply(MarkTaskReady(mission, T2, COORDINATOR, At(3)));
}

function Start(mission: Mission, taskId: TaskId, attempt: string, worker: string, ms: number): Mission {
  return Apply(
    BeginTaskAttempt(mission, { taskId, workerId: AsWorkerId(worker), attemptId: AsAttemptId(attempt), leaseDurationMs: LEASE_MS, inputDigest: SHA256Hex(attempt) }, COORDINATOR, At(ms)),
  );
}

function Publish(mission: Mission, attempt: string, artifact: string, ms: number): Mission {
  const digest = SHA256Hex(artifact);
  const staged = Apply(
    RecordStagedArtifact(mission, { artifactId: AsArtifactId(artifact), attemptId: AsAttemptId(attempt), digest, mediaType: "application/json", sizeBytes: 16 }, COORDINATOR, At(ms)),
  );
  return Apply(FinalizeArtifact(staged, AsArtifactId(artifact), digest, COORDINATOR, At(ms + 1)));
}

function Commit(mission: Mission, taskId: TaskId, attempt: string, artifact: string, ms: number): Mission {
  const verified = Apply(VerifyAttemptOutput(mission, taskId, AsAttemptId(attempt), AsArtifactId(artifact), true, COORDINATOR, At(ms)));
  return Apply(CommitTaskOutcome(verified, taskId, AsAttemptId(attempt), AsArtifactId(artifact), COORDINATOR, At(ms + 1)));
}

function Supporting(id: string, dependencies: readonly TaskId[], overrides: Partial<TaskDefinition> = {}): TaskDefinition {
  const base = RecoveryMissionInput().initialTasks[0];
  if (base === undefined) throw new Error("fixture has no tasks");
  const taskKey = SHA256Hex(`supporting-${id}`);
  return { ...base, taskId: AsTaskId(id), taskKey, contractVersion: `support-${id}`, dependencies, ...overrides };
}

describe("Task readiness and scheduling preconditions", () => {
  it("keeps a dependant out of the ready set until its dependency commits", () => {
    let mission = Running();
    expect(Code(MarkTaskReady(mission, T3, COORDINATOR, At(10)))).toBe("DEPENDENCIES_UNCOMMITTED");
    mission = Start(mission, T2, "a2", "w2", 10);
    mission = Publish(mission, "a2", "x-t2", 20);
    mission = Commit(mission, T2, "a2", "x-t2", 30);
    expect(Code(MarkTaskReady(mission, T2, COORDINATOR, At(40)))).toBe("INVALID_TASK_STATUS");
    mission = Apply(MarkTaskReady(mission, T3, COORDINATOR, At(40)));
    expect(mission.tasks[T3]?.status).toBe("ready");
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });

  it("refuses to start attempts outside a running mission, on unschedulable tasks, busy workers or past the worker limit", () => {
    const created = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
    const attempt = (mission: Mission, taskId: TaskId, id: string, worker: string) =>
      Code(BeginTaskAttempt(mission, { taskId, workerId: AsWorkerId(worker), attemptId: AsAttemptId(id), leaseDurationMs: LEASE_MS, inputDigest: SHA256Hex(id) }, COORDINATOR, At(5)));
    expect(attempt(created, T1, "a0", "w1")).toBe("MISSION_NOT_RUNNING");
    const running = Running();
    expect(attempt(running, T3, "a3", "w1")).toBe("TASK_NOT_SCHEDULABLE");
    expect(attempt(running, AsTaskId("t-missing"), "a9", "w1")).toBe("UNKNOWN_TASK");
    const busy = Start(running, T1, "a1", "w1", 5);
    expect(attempt(busy, T2, "a1", "w2")).toBe("DUPLICATE_ATTEMPT_ID");
    expect(attempt(busy, T2, "a2", "w1")).toBe("WORKER_UNAVAILABLE");
    expect(attempt(busy, T2, "a2", "w2")).toBe("WORKER_LIMIT_REACHED");
    const paused = Apply(SuspendMission(running, "operator pause", HUMAN, At(6)));
    expect(Code(MarkTaskReady(paused, T3, COORDINATOR, At(7)))).toBe("INVALID_MISSION_STATUS");
  });
});

describe("Leases and fencing", () => {
  it("extends only the current holder's lease, and never past the task's duration budget", () => {
    const mission = Start(Running(), T1, "a1", "w1", 100);
    const extended = ExtendTaskLease(mission, T1, AsAttemptId("a1"), 5_000, COORDINATOR, At(600));
    expect(extended.ok).toBe(true);
    if (extended.ok) {
      expect(extended.value.mission.tasks[T1]?.activeLease?.expiresAtMonotonicMs).toBe(5_600);
      expect(extended.value.event.kind).toBe("lease_extended");
    }
    expect(Code(ExtendTaskLease(mission, T1, AsAttemptId("a1"), 400_000, COORDINATOR, At(600)))).toBe("LEASE_EXCEEDS_DEADLINE");
    expect(Code(ExtendTaskLease(mission, T1, AsAttemptId("a1"), 0, COORDINATOR, At(600)))).toBe("NON_POSITIVE_INTEGER");
    expect(Code(ExtendTaskLease(mission, T2, AsAttemptId("a1"), 1_000, COORDINATOR, At(600)))).toBe("ATTEMPT_NOT_RUNNING");
  });

  it("reclaims an expired lease by advancing the fence, after which the old holder can neither renew, stage, reject nor interrupt", () => {
    let mission = Start(Running(), T1, "a1", "w1", 100);
    expect(Code(ReclaimExpiredLease(mission, T1, COORDINATOR, At(500)))).toBe("LEASE_NOT_EXPIRED");
    const reclaimed = ReclaimExpiredLease(mission, T1, COORDINATOR, At(100 + LEASE_MS + 1));
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok) return;
    mission = reclaimed.value.mission;
    expect(mission.tasks[T1]).toMatchObject({ status: "retryable", fenceCounter: 2, activeLease: null });
    expect(mission.workers["w1"]?.status).toBe("lost");
    expect(reclaimed.value.event.details).toMatchObject({ expiredFence: 1, newFence: 2 });

    mission = Start(mission, T1, "a1b", "w2", 1_200);
    expect(Code(ExtendTaskLease(mission, T1, AsAttemptId("a1"), 100, COORDINATOR, At(1_250)))).toBe("STALE_FENCE");
    const staleStage = RecordStagedArtifact(
      mission,
      { artifactId: AsArtifactId("x-stale"), attemptId: AsAttemptId("a1"), digest: SHA256Hex("stale"), mediaType: "application/json", sizeBytes: 4 },
      COORDINATOR,
      At(1_250),
    );
    expect(Code(staleStage)).toBe("STALE_FENCE");
    expect(Code(RejectTaskAttempt(mission, T1, AsAttemptId("a1"), "stale worker gives up", true, COORDINATOR, At(1_260)))).toBe("STALE_FENCE");
    expect(Code(InterruptTaskAttempt(mission, T1, AsAttemptId("a1"), "stale worker exits", false, COORDINATOR, At(1_260)))).toBe("STALE_FENCE");
    expect(mission.tasks[T1]?.status).toBe("running");
    expect(mission.attempts["a1b"]?.status).toBe("running");
  });

  it("treats a lease from another process incarnation as expired immediately", () => {
    const mission = Start(Running(), T1, "a1", "w1", 100);
    const foreign: Mission = { ...mission, session: { ...mission.session, incarnationId: AsProcessIncarnationId("proc-b") } };
    expect(Code(ReclaimExpiredLease(foreign, T1, COORDINATOR, At(200, "proc-b")))).toBe("ok");
  });

  it("blocks instead of retrying a task whose lease expires with an external operation in flight", () => {
    let mission = Start(Running(), T1, "a1", "w1", 100);
    const key = SHA256Hex("op");
    mission = Apply(
      BeginExternalOperation(
        mission,
        { operationId: AsOperationId("op-1"), operationKey: key, taskId: T1, attemptId: AsAttemptId("a1"), kind: "write@1", externalSystem: "remote", requestDigest: key, idempotencyKey: key, appliesOnce: true },
        COORDINATOR,
        At(150),
      ),
    );
    mission = Apply(ReclaimExpiredLease(mission, T1, COORDINATOR, At(5_000)));
    expect(mission.tasks[T1]).toMatchObject({ status: "blocked", blockReason: "Lease expired with unresolved external operation" });
    expect(Code(ClearTaskBlock(mission, T1, "try anyway", HUMAN, At(5_010)))).toBe("EXTERNAL_OP_UNRECONCILED");
    mission = Apply(SettleExternalOperation(mission, AsOperationId("op-1"), "failed", "remote has no such write", null, COORDINATOR, At(5_020)));
    mission = Apply(ClearTaskBlock(mission, T1, "operation settled as not applied", HUMAN, At(5_030)));
    expect(mission.tasks[T1]?.status).toBe("retryable");
    expect(Code(ClearTaskBlock(mission, T1, "again", HUMAN, At(5_040)))).toBe("TASK_NOT_BLOCKED");
  });
});

describe("Interrupting and rejecting attempts", () => {
  it("interrupts the current attempt into a retry, freeing or losing the worker as told", () => {
    const mission = Start(Running(), T1, "a1", "w1", 100);
    const freed = Apply(InterruptTaskAttempt(mission, T1, AsAttemptId("a1"), "cancelled by operator", false, COORDINATOR, At(200)));
    expect(freed.tasks[T1]).toMatchObject({ status: "retryable", fenceCounter: 2, activeLease: null });
    expect(freed.attempts["a1"]).toMatchObject({ status: "interrupted", failureReason: "cancelled by operator", endedAtMonotonicMs: 200 });
    expect(freed.workers["w1"]?.status).toBe("available");
    const lost = Apply(InterruptTaskAttempt(mission, T1, AsAttemptId("a1"), "worker vanished", true, COORDINATOR, At(200)));
    expect(lost.workers["w1"]?.status).toBe("lost");
    expect(Code(InterruptTaskAttempt(freed, T1, AsAttemptId("a1"), "twice", false, COORDINATOR, At(210)))).toBe("ATTEMPT_NOT_ACTIVE");
    expect(Code(InterruptTaskAttempt(mission, T2, AsAttemptId("a1"), "wrong task", false, COORDINATOR, At(210)))).toBe("UNKNOWN_ATTEMPT");
    expect(ValidateMissionConsistency(freed)).toEqual([]);
  });

  it("marks an interrupted attempt uncertain when it had an operation in flight", () => {
    let mission = Start(Running(), T1, "a1", "w1", 100);
    const key = SHA256Hex("op");
    mission = Apply(
      BeginExternalOperation(
        mission,
        { operationId: AsOperationId("op-1"), operationKey: key, taskId: T1, attemptId: AsAttemptId("a1"), kind: "write@1", externalSystem: "remote", requestDigest: key, idempotencyKey: key, appliesOnce: true },
        COORDINATOR,
        At(150),
      ),
    );
    mission = Apply(InterruptTaskAttempt(mission, T1, AsAttemptId("a1"), "killed", false, COORDINATOR, At(200)));
    expect(mission.attempts["a1"]?.status).toBe("uncertain");
    expect(mission.tasks[T1]?.status).toBe("blocked");
  });

  it("rejects the current attempt either for a retry or permanently", () => {
    const mission = Start(Running(), T1, "a1", "w1", 100);
    const retry = Apply(RejectTaskAttempt(mission, T1, AsAttemptId("a1"), "output failed its contract", false, COORDINATOR, At(200)));
    expect(retry.tasks[T1]?.status).toBe("retryable");
    expect(retry.workers["w1"]?.status).toBe("available");
    const permanent = Apply(RejectTaskAttempt(mission, T1, AsAttemptId("a1"), "task is impossible", true, COORDINATOR, At(200)));
    expect(permanent.tasks[T1]?.status).toBe("rejected");
    expect(Code(RejectTaskAttempt(permanent, T1, AsAttemptId("a1"), "again", true, COORDINATOR, At(210)))).toBe("TASK_NOT_RUNNING");
  });
});

describe("Artifact admission and task commitment", () => {
  it("admits artifacts only within the policy's size, media-type and identity rules, and only with the staged digest", () => {
    const mission = Start(Running(), T1, "a1", "w1", 100);
    const stage = (artifactId: string, mediaType: string, sizeBytes: number) =>
      Code(RecordStagedArtifact(mission, { artifactId: AsArtifactId(artifactId), attemptId: AsAttemptId("a1"), digest: SHA256Hex(artifactId), mediaType, sizeBytes }, COORDINATOR, At(150)));
    expect(stage("x-big", "application/json", 1_048_577)).toBe("ARTIFACT_SIZE_LIMIT");
    expect(stage("x-exe", "application/x-executable", 10)).toBe("DISALLOWED_MEDIA_TYPE");
    expect(Code(RecordStagedArtifact(mission, { artifactId: AsArtifactId("x"), attemptId: AsAttemptId("a-none"), digest: SHA256Hex("x"), mediaType: "application/json", sizeBytes: 1 }, COORDINATOR, At(150)))).toBe("UNKNOWN_ATTEMPT");
    const staged = Apply(
      RecordStagedArtifact(mission, { artifactId: AsArtifactId("x-ok"), attemptId: AsAttemptId("a1"), digest: SHA256Hex("ok"), mediaType: "application/json", sizeBytes: 2 }, COORDINATOR, At(160)),
    );
    expect(stage("x-ok", "application/json", 2)).toBe("ok");
    expect(Code(RecordStagedArtifact(staged, { artifactId: AsArtifactId("x-ok"), attemptId: AsAttemptId("a1"), digest: SHA256Hex("ok"), mediaType: "application/json", sizeBytes: 2 }, COORDINATOR, At(161)))).toBe("DUPLICATE_ARTIFACT_ID");
    expect(Code(FinalizeArtifact(staged, AsArtifactId("x-ok"), SHA256Hex("tampered"), COORDINATOR, At(170)))).toBe("ARTIFACT_DIGEST_MISMATCH");
    expect(Code(FinalizeArtifact(staged, AsArtifactId("x-none"), SHA256Hex("ok"), COORDINATOR, At(170)))).toBe("UNKNOWN_ARTIFACT");
    const durable = Apply(FinalizeArtifact(staged, AsArtifactId("x-ok"), SHA256Hex("ok"), COORDINATOR, At(171)));
    expect(Code(FinalizeArtifact(durable, AsArtifactId("x-ok"), SHA256Hex("ok"), COORDINATOR, At(172)))).toBe("ARTIFACT_NOT_STAGED");
  });

  it("commits only a verified output produced by the committing attempt, and never twice", () => {
    let mission = Start(Running(), T1, "a1", "w1", 100);
    mission = Publish(mission, "a1", "x-t1", 120);
    const notVerified = CommitTaskOutcome(mission, T1, AsAttemptId("a1"), AsArtifactId("x-t1"), COORDINATOR, At(130));
    expect(Code(notVerified)).toBe("ATTEMPT_OUTPUT_UNVERIFIED");
    expect(Code(VerifyAttemptOutput(mission, T1, AsAttemptId("a1"), AsArtifactId("x-t1"), false, COORDINATOR, At(130)))).toBe("ACCEPTANCE_FAILED");
    expect(Code(VerifyAttemptOutput(mission, T1, AsAttemptId("a1"), AsArtifactId("x-missing"), true, COORDINATOR, At(130)))).toBe("ARTIFACT_NOT_DURABLE_OR_UNOWNED");

    let other = Apply(ReclaimExpiredLease(mission, T1, COORDINATOR, At(100 + LEASE_MS + 1)));
    other = Start(other, T1, "a1b", "w2", 1_200);
    expect(Code(VerifyAttemptOutput(other, T1, AsAttemptId("a1b"), AsArtifactId("x-t1"), true, COORDINATOR, At(1_210)))).toBe("ARTIFACT_NOT_DURABLE_OR_UNOWNED");

    mission = Commit(mission, T1, "a1", "x-t1", 150);
    expect(mission.tasks[T1]).toMatchObject({ status: "committed", committedArtifactId: "x-t1", activeLease: null });
    expect(Code(CommitTaskOutcome(mission, T1, AsAttemptId("a1"), AsArtifactId("x-t1"), COORDINATOR, At(160)))).toBe("TASK_NOT_RUNNING");
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });
});

describe("Supporting tasks added during planning", () => {
  it("accepts well-formed supporting tasks and refuses duplicates, unknown snapshots, foreign revisions, missing dependencies and cycles", () => {
    const created = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
    const added = Apply(AddSupportingTasks(created, [Supporting("s1", [T1])], COORDINATOR, At(1)));
    expect(added.tasks["s1"]?.status).toBe("planned");
    expect(added.revisions[added.currentRevisionId]?.requiredTaskIds).not.toContain("s1");
    const add = (tasks: readonly TaskDefinition[]) => Code(AddSupportingTasks(added, tasks, COORDINATOR, At(2)));
    expect(add([])).toBe("EMPTY_TASK_LIST");
    expect(add([Supporting("s1", [])])).toBe("DUPLICATE_TASK_ID");
    expect(add([Supporting("s2", [], { snapshotId: AsSnapshotId("snap-unknown") })])).toBe("UNKNOWN_SNAPSHOT");
    expect(add([Supporting("s2", [], { createdInRevision: AsMissionRevisionId("rev-9") })])).toBe("TASK_REVISION_MISMATCH");
    expect(add([Supporting("s2", [AsTaskId("t-missing")])])).toBe("UNDEFINED_DEPENDENCY");
    expect(add([Supporting("s2", [AsTaskId("s3")]), Supporting("s3", [AsTaskId("s2")])])).toBe("CYCLIC_TASK_GRAPH");

    const running = Running();
    expect(Code(AddSupportingTasks(running, [Supporting("s9", [])], COORDINATOR, At(10)))).toBe("PLANNING_DISABLED");
  });

  it("refuses a supporting task that reuses the logical key of a committed task", () => {
    let mission = Start(Running(), T1, "a1", "w1", 100);
    mission = Publish(mission, "a1", "x-t1", 120);
    mission = Commit(mission, T1, "a1", "x-t1", 130);
    const planning: Mission = { ...mission, policies: Object.fromEntries(Object.entries(mission.policies).map(([id, policy]) => [id, { ...policy, allowDynamicPlanning: true }])) };
    const taskKey = mission.tasks[T1]?.taskKey;
    if (taskKey === undefined) throw new Error("missing key");
    expect(Code(AddSupportingTasks(planning, [Supporting("s-dup", [], { taskKey })], COORDINATOR, At(140)))).toBe("DUPLICATE_COMMITTED_TASK_KEY");
    const freshKey = ComputeTaskKey({ missionId: RECOVERY_MISSION_ID, kind: "analysis", snapshotId: AsSnapshotId("snap-recovery"), inputs: [], specRevision: null, contractVersion: "fresh" });
    if (!freshKey.ok) throw new Error(freshKey.error.message);
    expect(Code(AddSupportingTasks(planning, [Supporting("s-new", [], { taskKey: freshKey.value })], COORDINATOR, At(140)))).toBe("ok");
  });
});

