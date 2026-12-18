import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AsArtifactId,
  AsAttemptId,
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  BeginTaskAttempt,
  CommitTaskOutcome,
  ComputeTaskKey,
  FinalizeArtifact,
  InitializeMission,
  LaunchMission,
  MarkTaskReady,
  ReclaimExpiredLease,
  RecordElapsedTime,
  RecordStagedArtifact,
  RecoverMission,
  SHA256Hex,
  ValidateMissionConsistency,
  VerifyAttemptOutput,
  type Actor,
  type ClockReading,
  type Mission,
  type RunPolicy,
  type SourceSnapshot,
  type TaskDefinition,
} from "../../src/state/index.ts";
import { AllArtifactsVerified } from "../support/change-fixtures.ts";

const HUMAN_ACTOR: Actor = { actorId: "joe", role: "human" };
const COORDINATOR_ACTOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };

type ActionKind =
  | "launch"
  | "ready_t1"
  | "ready_t2"
  | "attempt_t1_w1"
  | "attempt_t1_w2"
  | "attempt_t2_w1"
  | "attempt_t2_w2"
  | "stage_latest"
  | "finalize_latest_artifact"
  | "verify_latest_attempt"
  | "commit_latest_task"
  | "reclaim_t1"
  | "reclaim_t2"
  | "advance_clock"
  | "recover_session";

function BuildInitialMission(): Mission {
  const clock: ClockReading = {
    monotonicMs: 0,
    wallClockUtc: "2026-12-18T10:00:00.000Z",
    clockSource: "prop.monotonic",
    processIncarnation: AsProcessIncarnationId("proc-0"),
  };
  const policy: RunPolicy = {
    policyId: AsPolicyId("pol-prop"),
    missionDeadlineMs: 10_000_000,
    taskTimeoutMs: 10_000,
    retryLimit: 5,
    workerLimit: 2,
    tokenBudget: 100_000,
    checkerCpuLimit: 2,
    checkerMemoryMb: 512,
    checkerTimeoutMs: 5000,
    artifactLimit: 100,
    maxArtifactBytes: 10_000,
    allowedMediaTypes: ["application/json"],
    delegationLimit: 5,
    writeScope: [],
    networkScope: [],
    maxEvidenceGapSeconds: 600,
    allowDynamicPlanning: false,
    evidenceRuleSet: "strict",
    remediation: null,
  };
  const snapshot: SourceSnapshot = {
    snapshotId: AsSnapshotId("snap-1"),
    repository: "iohaus/rainbase",
    commit: "a".repeat(40),
    treeDigest: SHA256Hex("tree"),
    dependencyDigest: SHA256Hex("dep"),
    buildConfigDigest: SHA256Hex("cfg"),
    submoduleDigests: {},
    workingTreeDigest: null,
  };
  const makeTask = (id: string, deps: readonly string[]): TaskDefinition => {
    const key = ComputeTaskKey({
      missionId: AsMissionId("m-prop"),
      kind: "triage",
      snapshotId: snapshot.snapshotId,
      inputs: [],
      specRevision: null,
      contractVersion: id,
    });
    if (!key.ok) throw new Error(key.error.message);
    return {
      taskId: AsTaskId(id),
      taskKey: key.value,
      createdInRevision: AsMissionRevisionId("rev-1"),
      kind: "triage",
      snapshotId: snapshot.snapshotId,
      inputs: [],
      specRevision: null,
      dependencies: deps.map(AsTaskId),
      role: "triage",
      acceptanceRule: "pred-1",
      contractVersion: id,
      budget: { maxDurationMs: 5000, maxTokens: 1000, maxRetries: 5, maxArtifacts: 10, maxDelegations: 1 },
      writeScope: [],
    };
  };
  const t1 = makeTask("t1", []);
  const t2 = makeTask("t2", ["t1"]);
  const created = InitializeMission(
    {
      missionId: AsMissionId("m-prop"),
      initialRevision: {
        revisionId: AsMissionRevisionId("rev-1"),
        missionId: AsMissionId("m-prop"),
        parentRevisionId: null,
        objective: "Property verification",
        targetRule: "pinned",
        requiredTaskIds: [t1.taskId, t2.taskId],
        requiredPropertyIds: [],
        policyId: policy.policyId,
        crewConfigDigest: SHA256Hex("crew"),
        createdBy: HUMAN_ACTOR,
        approvalId: null,
        priorEvidenceNote: null,
        createdAtUtc: clock.wallClockUtc,
      },
      policy,
      initialSnapshot: snapshot,
      initialTasks: [t1, t2],
      initialSpecifications: [],
      initialProperties: [],
      initialWorkers: [
        { workerId: AsWorkerId("w1"), status: "available", activeAttemptId: null },
        { workerId: AsWorkerId("w2"), status: "available", activeAttemptId: null },
      ],
    },
    HUMAN_ACTOR,
    clock,
  );
  if (!created.ok) throw new Error(created.error.message);
  return created.value.mission;
}

describe("Randomized mission execution properties", () => {
  it("preserves consistency rules and commit monotonicity across arbitrary interleavings", async () => {
    const actionArb = fc.constantFrom<ActionKind>(
      "launch",
      "ready_t1",
      "ready_t2",
      "attempt_t1_w1",
      "attempt_t1_w2",
      "attempt_t2_w1",
      "attempt_t2_w2",
      "stage_latest",
      "finalize_latest_artifact",
      "verify_latest_attempt",
      "commit_latest_task",
      "reclaim_t1",
      "reclaim_t2",
      "advance_clock",
      "recover_session",
    );

    await fc.assert(
      fc.property(fc.array(actionArb, { minLength: 1, maxLength: 60 }), (actions) => {
        let mission = BuildInitialMission();
        let mono = 0;
        let incNum = 0;
        let attemptSeq = 0;
        let artifactSeq = 0;
        const committedResults = new Map<string, string>();

        const clock = (): ClockReading => ({
          monotonicMs: mono,
          wallClockUtc: "2026-12-18T10:00:00.000Z",
          clockSource: "prop.monotonic",
          processIncarnation: AsProcessIncarnationId(`proc-${String(incNum)}`),
        });

        for (const action of actions) {
          const prevEventsLen = mission.events.length;
          let outcome: { readonly ok: boolean; readonly value?: { readonly mission: Mission } } = { ok: false };

          switch (action) {
            case "launch":
              outcome = LaunchMission(mission, HUMAN_ACTOR, clock());
              break;
            case "ready_t1":
              outcome = MarkTaskReady(mission, AsTaskId("t1"), COORDINATOR_ACTOR, clock());
              break;
            case "ready_t2":
              outcome = MarkTaskReady(mission, AsTaskId("t2"), COORDINATOR_ACTOR, clock());
              break;
            case "attempt_t1_w1":
            case "attempt_t1_w2":
            case "attempt_t2_w1":
            case "attempt_t2_w2": {
              attemptSeq += 1;
              const taskId = action.includes("t1") ? AsTaskId("t1") : AsTaskId("t2");
              const workerId = action.includes("w1") ? AsWorkerId("w1") : AsWorkerId("w2");
              outcome = BeginTaskAttempt(
                mission,
                {
                  taskId,
                  workerId,
                  attemptId: AsAttemptId(`a-${String(attemptSeq)}`),
                  leaseDurationMs: 100,
                  inputDigest: SHA256Hex(`in-${String(attemptSeq)}`),
                },
                COORDINATOR_ACTOR,
                clock(),
              );
              break;
            }
            case "stage_latest": {
              const active = Object.values(mission.attempts).find((a) => a.status === "running");
              if (active !== undefined) {
                artifactSeq += 1;
                outcome = RecordStagedArtifact(
                  mission,
                  {
                    artifactId: AsArtifactId(`x-${String(artifactSeq)}`),
                    attemptId: active.attemptId,
                    digest: SHA256Hex(`bytes-${String(artifactSeq)}`),
                    mediaType: "application/json",
                    sizeBytes: 32,
                  },
                  COORDINATOR_ACTOR,
                  clock(),
                );
              }
              break;
            }
            case "finalize_latest_artifact": {
              const staged = Object.values(mission.artifacts).find((x) => x.status === "staged");
              if (staged !== undefined) {
                outcome = FinalizeArtifact(mission, staged.artifactId, staged.digest, COORDINATOR_ACTOR, clock());
              }
              break;
            }
            case "verify_latest_attempt": {
              const active = Object.values(mission.attempts).find((a) => a.status === "running");
              if (active !== undefined) {
                const durable = Object.values(mission.artifacts).find(
                  (x) => x.status === "durable" && x.producerAttemptId === active.attemptId,
                );
                if (durable !== undefined) {
                  outcome = VerifyAttemptOutput(
                    mission,
                    active.taskId,
                    active.attemptId,
                    durable.artifactId,
                    true,
                    COORDINATOR_ACTOR,
                    clock(),
                  );
                }
              }
              break;
            }
            case "commit_latest_task": {
              const verified = Object.values(mission.attempts).find((a) => a.status === "output_verified");
              if (verified?.outputArtifactId !== null && verified?.outputArtifactId !== undefined) {
                outcome = CommitTaskOutcome(
                  mission,
                  verified.taskId,
                  verified.attemptId,
                  verified.outputArtifactId,
                  COORDINATOR_ACTOR,
                  clock(),
                );
              }
              break;
            }
            case "reclaim_t1":
              mono += 200;
              outcome = ReclaimExpiredLease(mission, AsTaskId("t1"), COORDINATOR_ACTOR, clock());
              break;
            case "reclaim_t2":
              mono += 200;
              outcome = ReclaimExpiredLease(mission, AsTaskId("t2"), COORDINATOR_ACTOR, clock());
              break;
            case "advance_clock":
              mono += 50;
              outcome = RecordElapsedTime(mission, COORDINATOR_ACTOR, clock());
              break;
            case "recover_session":
              incNum += 1;
              mono = 0;
              outcome = RecoverMission(mission, AllArtifactsVerified(mission), COORDINATOR_ACTOR, clock());
              break;
          }

          if (outcome.ok && outcome.value !== undefined) {
            mission = outcome.value.mission;
            expect(mission.events.length).toBe(prevEventsLen + 1);
            expect(ValidateMissionConsistency(mission)).toEqual([]);

            for (const task of Object.values(mission.tasks)) {
              const prevCommitted = committedResults.get(task.taskId);
              if (prevCommitted !== undefined) {
                expect(task.status).toBe("committed");
                expect(task.committedArtifactId).toBe(prevCommitted);
              } else if (task.status === "committed") {
                expect(task.committedArtifactId).not.toBeNull();
                if (task.committedArtifactId !== null) {
                  committedResults.set(task.taskId, task.committedArtifactId);
                }
              }
            }
          }
        }
      }),
      { numRuns: 300, seed: 20261218 },
    );
  });
});
