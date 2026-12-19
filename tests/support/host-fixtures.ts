import {
  AsMissionId,
  AsMissionRevisionId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  ComputeTaskKey,
  SHA256Hex,
  type InitializeMissionInput,
  type MissionId,
  type Result,
  type TaskDefinition,
  type TaskId,
} from "../../src/state/index.ts";
import { MakePolicy } from "./change-fixtures.ts";

export const HOST_OPERATOR = { actorId: "operator-1", role: "human" } as const;
export const DEFAULT_LEASE_MS = 2_000;

const SNAPSHOT = AsSnapshotId("snap-host");

export interface TaskSpec {
  readonly id: string;
  readonly kind: string;
  readonly dependencies?: readonly string[];
}

function Must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function Task(missionId: MissionId, spec: TaskSpec, leaseMs: number): TaskDefinition {
  const taskId = AsTaskId(spec.id);
  const contractVersion = `v1-${spec.id}`;
  return {
    taskId,
    taskKey: Must(ComputeTaskKey({ missionId, kind: spec.kind, snapshotId: SNAPSHOT, inputs: [], specRevision: null, contractVersion })),
    createdInRevision: AsMissionRevisionId("rev-1"),
    kind: spec.kind,
    snapshotId: SNAPSHOT,
    inputs: [],
    specRevision: null,
    dependencies: (spec.dependencies ?? []).map((id): TaskId => AsTaskId(id)),
    role: spec.kind,
    acceptanceRule: "schema-v1",
    contractVersion,
    budget: { maxDurationMs: leaseMs, maxTokens: 1_000, maxRetries: 2, maxArtifacts: 10, maxDelegations: 0 },
    writeScope: [],
  };
}

export function HostMissionInput(missionId: string, specs: readonly TaskSpec[], leaseMs = DEFAULT_LEASE_MS, workerCount = 1): InitializeMissionInput {
  const id = AsMissionId(missionId);
  const policy = MakePolicy(null);
  const tasks = specs.map((spec) => Task(id, spec, leaseMs));
  return {
    missionId: id,
    initialRevision: {
      revisionId: AsMissionRevisionId("rev-1"),
      missionId: id,
      parentRevisionId: null,
      objective: "Host-driven mission",
      targetRule: "pinned-main",
      requiredTaskIds: tasks.map((task) => task.taskId),
      requiredPropertyIds: [],
      policyId: policy.policyId,
      crewConfigDigest: SHA256Hex("crew"),
      createdBy: HOST_OPERATOR,
      approvalId: null,
      priorEvidenceNote: null,
      createdAtUtc: "2026-12-19T09:00:00.000Z",
    },
    policy,
    initialSnapshot: {
      snapshotId: SNAPSHOT,
      repository: "example/target",
      commit: "b".repeat(40),
      treeDigest: SHA256Hex("tree"),
      dependencyDigest: SHA256Hex("deps"),
      buildConfigDigest: SHA256Hex("build"),
      submoduleDigests: {},
      workingTreeDigest: null,
    },
    initialTasks: tasks,
    initialSpecifications: [],
    initialProperties: [],
    initialWorkers: Array.from({ length: workerCount }, (_, index) => ({
      workerId: AsWorkerId(index === 0 ? "w-host" : `w-host-${String(index + 1)}`),
      status: "available" as const,
      activeAttemptId: null,
    })),
  };
}
