import {
  AsArtifactId,
  AsAttemptId,
  AsChangeId,
  AsFindingId,
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  BeginTaskAttempt,
  ComputeTaskKey,
  FinalizeArtifact,
  InitializeMission,
  LaunchMission,
  MarkTaskReady,
  RecordFinding,
  RecordStagedArtifact,
  SHA256Hex,
  type Actor,
  type ArtifactId,
  type ChangeProposal,
  type ClockReading,
  type Digest,
  type InitializeMissionInput,
  type Mission,
  type MissionChange,
  type RecoveryObservations,
  type RemediationEnvelope,
  type Result,
  type RunPolicy,
  type TaskDefinition,
} from "../../src/state/index.ts";

export const HUMAN: Actor = { actorId: "operator-1", role: "human" };
export const COORDINATOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };
export const AGENT: Actor = { actorId: "remediation-planner", role: "agent" };
export const WORKER: Actor = { actorId: "coding-worker", role: "worker" };

export const BASE_COMMIT = "a".repeat(40);
export const MISSION_ID = AsMissionId("m-change");
export const SNAPSHOT_ID = AsSnapshotId("snap-change");
export const FINDING_ID = AsFindingId("f-1");
export const TASK_ID = AsTaskId("t-remediate");
export const ATTEMPT_ID = AsAttemptId("a-remediate");
export const CHANGE_ID = AsChangeId("c-1");

export const LOW_RISK_ENVELOPE: RemediationEnvelope = {
  permittedPaths: ["src/lib"],
  allowedClasses: ["maintainability", "reliability"],
  automaticCodingWorker: true,
  maxPermittedPaths: 4,
  pullRequestPolicy: "automatic",
};

let clockTick = 1_000;

export function NextClock(wallClockUtc = "2026-12-18T10:00:00.000Z"): ClockReading {
  clockTick += 10;
  return {
    monotonicMs: clockTick,
    wallClockUtc,
    clockSource: "test.monotonic",
    processIncarnation: AsProcessIncarnationId("proc-change"),
  };
}

export function Unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

export function Apply(result: Result<MissionChange>): Mission {
  return Unwrap(result).mission;
}

export function MakePolicy(remediation: RemediationEnvelope | null): RunPolicy {
  return {
    policyId: AsPolicyId("pol-change"),
    missionDeadlineMs: 3_600_000,
    taskTimeoutMs: 600_000,
    retryLimit: 2,
    workerLimit: 1,
    tokenBudget: 100_000,
    checkerCpuLimit: 1,
    checkerMemoryMb: 512,
    checkerTimeoutMs: 60_000,
    artifactLimit: 100,
    maxArtifactBytes: 1_048_576,
    allowedMediaTypes: ["application/json", "text/plain", "text/x-diff"],
    delegationLimit: 4,
    writeScope: ["src/", ".github/", "package.json"],
    networkScope: [],
    maxEvidenceGapSeconds: 900,
    allowDynamicPlanning: false,
    evidenceRuleSet: "strict",
    remediation,
  };
}

function MakeTask(): TaskDefinition {
  const taskKey = Unwrap(
    ComputeTaskKey({
      missionId: MISSION_ID,
      kind: "remediation",
      snapshotId: SNAPSHOT_ID,
      inputs: [],
      specRevision: null,
      contractVersion: "remediation-v1",
    }),
  );
  return {
    taskId: TASK_ID,
    taskKey,
    createdInRevision: AsMissionRevisionId("rev-1"),
    kind: "remediation",
    snapshotId: SNAPSHOT_ID,
    inputs: [],
    specRevision: null,
    dependencies: [],
    role: "remediation",
    acceptanceRule: "candidate-review-ready",
    contractVersion: "remediation-v1",
    budget: { maxDurationMs: 300_000, maxTokens: 10_000, maxRetries: 1, maxArtifacts: 40, maxDelegations: 0 },
    writeScope: ["src/"],
  };
}

export function MakeMissionInput(remediation: RemediationEnvelope | null, baseCommit = BASE_COMMIT): InitializeMissionInput {
  const policy = MakePolicy(remediation);
  const task = MakeTask();
  return {
        missionId: MISSION_ID,
        initialRevision: {
          revisionId: AsMissionRevisionId("rev-1"),
          missionId: MISSION_ID,
          parentRevisionId: null,
          objective: "Remediate confirmed SonarQube findings",
          targetRule: "pinned-main",
          requiredTaskIds: [task.taskId],
          requiredPropertyIds: [],
          policyId: policy.policyId,
          crewConfigDigest: SHA256Hex("crew-v1"),
          createdBy: HUMAN,
          approvalId: null,
          priorEvidenceNote: null,
          createdAtUtc: "2026-12-18T09:00:00.000Z",
        },
        policy,
        initialSnapshot: {
          snapshotId: SNAPSHOT_ID,
          repository: "example/target",
          commit: baseCommit,
          treeDigest: SHA256Hex("tree"),
          dependencyDigest: SHA256Hex("deps"),
          buildConfigDigest: SHA256Hex("build"),
          submoduleDigests: {},
          workingTreeDigest: null,
        },
        initialTasks: [task],
        initialSpecifications: [],
        initialProperties: [],
        initialWorkers: [{ workerId: AsWorkerId("w-1"), status: "available", activeAttemptId: null }],
  };
}

export function CreateMission(remediation: RemediationEnvelope | null): Mission {
  return Apply(InitializeMission(MakeMissionInput(remediation), HUMAN, NextClock()));
}

export function AddDurableArtifact(mission: Mission, id: string, content: string): { readonly mission: Mission; readonly artifactId: ArtifactId; readonly digest: Digest } {
  const artifactId = AsArtifactId(id);
  const digest = SHA256Hex(content);
  const staged = Apply(
    RecordStagedArtifact(
      mission,
      { artifactId, attemptId: ATTEMPT_ID, digest, mediaType: "application/json", sizeBytes: Buffer.byteLength(content) },
      COORDINATOR,
      NextClock(),
    ),
  );
  return { mission: Apply(FinalizeArtifact(staged, artifactId, digest, COORDINATOR, NextClock())), artifactId, digest };
}

export function CreateRunningMissionWithFinding(remediation: RemediationEnvelope | null): Mission {
  let mission = Apply(LaunchMission(CreateMission(remediation), HUMAN, NextClock()));
  mission = Apply(MarkTaskReady(mission, TASK_ID, COORDINATOR, NextClock()));
  mission = Apply(
    BeginTaskAttempt(
      mission,
      { taskId: TASK_ID, workerId: AsWorkerId("w-1"), attemptId: ATTEMPT_ID, leaseDurationMs: 600_000, inputDigest: SHA256Hex("in") },
      COORDINATOR,
      NextClock(),
    ),
  );
  const evidence = AddDurableArtifact(mission, "x-evidence", "sonarqube issue evidence");
  return Apply(
    RecordFinding(
      evidence.mission,
      {
        findingId: FINDING_ID,
        createdInRevision: evidence.mission.currentRevisionId,
        propertyId: null,
        snapshotId: SNAPSHOT_ID,
        evidenceArtifactIds: [evidence.artifactId],
        summary: "Unused local variable",
        status: "confirmed",
        basis: "SonarQube issue and source read",
        reproductionArtifactId: null,
        outcome: "implementation_defect",
      },
      COORDINATOR,
      NextClock(),
    ),
  );
}

export function MakeProposal(overrides: Partial<ChangeProposal> = {}): ChangeProposal {
  return {
    changeId: CHANGE_ID,
    findingId: FINDING_ID,
    snapshotId: SNAPSHOT_ID,
    permittedPaths: ["src/lib/format.ts"],
    intendedEffect: "Remove the unused local variable without changing behaviour",
    acceptanceCriteria: "Existing tests pass and the SonarQube issue is gone",
    requiredChecks: [],
    remediationClass: "maintainability",
    declaredRisk: "low_bounded",
    ...overrides,
  };
}

export function AllArtifactsVerified(mission: Mission): RecoveryObservations {
  return {
    artifactChecks: Object.values(mission.artifacts)
      .filter((artifact) => artifact.status === "durable")
      .map((artifact) => ({ artifactId: artifact.artifactId, status: "verified" as const })),
  };
}
