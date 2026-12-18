import { join } from "node:path";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AsArtifactId,
  AsAttemptId,
  AsMissionId,
  AsMissionRevisionId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  ComputeTaskKey,
  CreateSystemMonotonicClock,
  SHA256Hex,
  type Actor,
  type ArtifactId,
  type AttemptId,
  type InitializeMissionInput,
  type MissionChange,
  type Result,
  type TaskDefinition,
  type TaskId,
} from "../../src/state/index.ts";
import { MakePolicy } from "./change-fixtures.ts";

export const RECOVERY_MISSION_ID = AsMissionId("m-recovery");
export const OPERATOR: Actor = { actorId: "operator-1", role: "human" };
export const COORDINATOR_ACTOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };
export const T1 = AsTaskId("t1");
export const T2 = AsTaskId("t2");
export const T3 = AsTaskId("t3");
const SNAPSHOT = AsSnapshotId("snap-recovery");
const LEASE_MS = 3_600_000;

export interface Stores {
  readonly ledger: MissionLedger;
  readonly artifacts: ArtifactStore;
  readonly coordinator: MissionCoordinator;
  Close(): void;
}

export function OpenStores(dataDir: string, incarnation: string): Stores {
  const opened = MissionLedger.Open(join(dataDir, "rainbase.sqlite"));
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  const artifacts = new ArtifactStore(join(dataDir, "artifacts"));
  const coordinator = new MissionCoordinator({
    ledger: opened.value,
    artifacts,
    clock: CreateSystemMonotonicClock(AsProcessIncarnationId(incarnation)),
  });
  return {
    ledger: opened.value,
    artifacts,
    coordinator,
    Close: () => {
      opened.value.Close();
    },
  };
}

export function Must<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function Task(id: TaskId, dependencies: readonly TaskId[]): TaskDefinition {
  const taskKey = Must(
    ComputeTaskKey({ missionId: RECOVERY_MISSION_ID, kind: "analysis", snapshotId: SNAPSHOT, inputs: [], specRevision: null, contractVersion: `v1-${id}` }),
  );
  return {
    taskId: id,
    taskKey,
    createdInRevision: AsMissionRevisionId("rev-1"),
    kind: "analysis",
    snapshotId: SNAPSHOT,
    inputs: [],
    specRevision: null,
    dependencies,
    role: "analysis",
    acceptanceRule: "schema-v1",
    contractVersion: `v1-${id}`,
    budget: { maxDurationMs: 300_000, maxTokens: 1_000, maxRetries: 2, maxArtifacts: 10, maxDelegations: 0 },
    writeScope: [],
  };
}

export function RecoveryMissionInput(): InitializeMissionInput {
  const policy = MakePolicy(null);
  const tasks = [Task(T1, []), Task(T2, []), Task(T3, [T2])];
  return {
    missionId: RECOVERY_MISSION_ID,
    initialRevision: {
      revisionId: AsMissionRevisionId("rev-1"),
      missionId: RECOVERY_MISSION_ID,
      parentRevisionId: null,
      objective: "Recovery fixture",
      targetRule: "pinned-main",
      requiredTaskIds: tasks.map((task) => task.taskId),
      requiredPropertyIds: [],
      policyId: policy.policyId,
      crewConfigDigest: SHA256Hex("crew"),
      createdBy: OPERATOR,
      approvalId: null,
      priorEvidenceNote: null,
      createdAtUtc: "2026-12-18T09:00:00.000Z",
    },
    policy,
    initialSnapshot: {
      snapshotId: SNAPSHOT,
      repository: "example/target",
      commit: "a".repeat(40),
      treeDigest: SHA256Hex("tree"),
      dependencyDigest: SHA256Hex("deps"),
      buildConfigDigest: SHA256Hex("build"),
      submoduleDigests: {},
      workingTreeDigest: null,
    },
    initialTasks: tasks,
    initialSpecifications: [],
    initialProperties: [],
    initialWorkers: [
      { workerId: AsWorkerId("w1"), status: "available", activeAttemptId: null },
      { workerId: AsWorkerId("w2"), status: "available", activeAttemptId: null },
    ],
  };
}

export function SeedMission(coordinator: MissionCoordinator): void {
  Must(coordinator.CreateMission(RecoveryMissionInput(), OPERATOR));
  Must(coordinator.LaunchMission(RECOVERY_MISSION_ID, OPERATOR));
  Must(coordinator.MarkTaskReady(RECOVERY_MISSION_ID, T1, COORDINATOR_ACTOR));
  Must(coordinator.MarkTaskReady(RECOVERY_MISSION_ID, T2, COORDINATOR_ACTOR));
}

export function StartAttempt(coordinator: MissionCoordinator, taskId: TaskId, attempt: string, worker: string): AttemptId {
  const attemptId = AsAttemptId(attempt);
  Must(
    coordinator.BeginTaskAttempt(
      RECOVERY_MISSION_ID,
      { taskId, workerId: AsWorkerId(worker), attemptId, leaseDurationMs: LEASE_MS, inputDigest: SHA256Hex(`${attempt}-input`) },
      COORDINATOR_ACTOR,
    ),
  );
  return attemptId;
}

export function PublishOutput(coordinator: MissionCoordinator, attemptId: AttemptId, artifact: string): ArtifactId {
  const artifactId = AsArtifactId(artifact);
  Must(coordinator.PublishAndFinalizeArtifact(RECOVERY_MISSION_ID, artifactId, attemptId, Buffer.from(`{"output":"${artifact}"}`), "application/json", COORDINATOR_ACTOR));
  return artifactId;
}

export function CommitOutput(coordinator: MissionCoordinator, taskId: TaskId, attemptId: AttemptId, artifactId: ArtifactId): MissionChange {
  Must(coordinator.VerifyAttemptOutput(RECOVERY_MISSION_ID, taskId, attemptId, artifactId, true, COORDINATOR_ACTOR));
  return Must(coordinator.CommitTaskOutcome(RECOVERY_MISSION_ID, taskId, attemptId, artifactId, COORDINATOR_ACTOR));
}
