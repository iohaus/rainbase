import type { MissionCoordinator } from "../coordinator/mission-coordinator.ts";
import type { OmegaRunner } from "../runtime/omega/index.ts";
import {
  AsArtifactId,
  AsAttemptId,
  AsMissionRevisionId,
  AsTaskId,
  AsWorkerId,
  ComputeTaskKey,
  Err,
  MakeError,
  Ok,
  SHA256Hex,
  type Actor,
  type ArtifactId,
  type Digest,
  type MissionId,
  type Result,
  type RunPolicy,
  type SourceSnapshot,
  type TaskDefinition,
} from "../state/index.ts";
import type { ToolGateway } from "../tools/gateway/index.ts";
import {
  ParseReviewReport,
  ParseTriageReport,
  SerializeCompactHandoff,
  WrapUntrustedData,
  type ReviewReport,
  type TriageReport,
} from "./crew-contracts.ts";
import { REVIEWER_ROLE_ID, TRIAGE_ROLE_ID } from "./crew-definition.ts";

const COORDINATOR_ACTOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };
const TRIAGE_ACTOR: Actor = { actorId: "triage-investigator", role: "agent" };

export interface RunTriageSliceInput {
  readonly missionId: MissionId;
  readonly snapshot: SourceSnapshot;
  readonly policy: RunPolicy;
  readonly crewConfigDigest: Digest;
  readonly sonarqubeProjectKey: string;
  readonly sonarqubeBranch: string;
  readonly workspaceRoot: string;
  readonly humanActor: Actor;
  readonly coordinator: MissionCoordinator;
  readonly gateway: ToolGateway;
  readonly omegaRunner: OmegaRunner;
}

export interface TriageSliceOutcome {
  readonly missionId: MissionId;
  readonly triageArtifactId: ArtifactId;
  readonly reviewArtifactId: ArtifactId;
  readonly triageOmegaRunId: string;
  readonly reviewOmegaRunId: string;
  readonly triageReport: TriageReport;
  readonly reviewReport: ReviewReport;
  readonly disagreementDetected: boolean;
}

export async function RunTriageSlice(input: RunTriageSliceInput): Promise<Result<TriageSliceOutcome>> {
  const revisionId = AsMissionRevisionId("rev-1");
  const triageTaskId = AsTaskId("triage-sonarqube");
  const reviewTaskId = AsTaskId("review-triage");
  const workerId = AsWorkerId("omega-worker-1");

  const triageKey = ComputeTaskKey({
    missionId: input.missionId,
    kind: "sonarqube_triage",
    snapshotId: input.snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    contractVersion: "triage-v1",
  });
  if (!triageKey.ok) return triageKey;

  const reviewKey = ComputeTaskKey({
    missionId: input.missionId,
    kind: "independent_review",
    snapshotId: input.snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    contractVersion: "review-v1",
  });
  if (!reviewKey.ok) return reviewKey;

  const triageTask: TaskDefinition = {
    taskId: triageTaskId,
    taskKey: triageKey.value,
    createdInRevision: revisionId,
    kind: "sonarqube_triage",
    snapshotId: input.snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    dependencies: [],
    role: TRIAGE_ROLE_ID,
    acceptanceRule: "triage-report-v1",
    contractVersion: "triage-v1",
    budget: { maxDurationMs: 60_000, maxTokens: 20_000, maxRetries: 2, maxArtifacts: 5, maxDelegations: 0 },
    writeScope: [],
  };

  const reviewTask: TaskDefinition = {
    taskId: reviewTaskId,
    taskKey: reviewKey.value,
    createdInRevision: revisionId,
    kind: "independent_review",
    snapshotId: input.snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    dependencies: [triageTaskId],
    role: REVIEWER_ROLE_ID,
    acceptanceRule: "review-report-v1",
    contractVersion: "review-v1",
    budget: { maxDurationMs: 60_000, maxTokens: 20_000, maxRetries: 2, maxArtifacts: 5, maxDelegations: 0 },
    writeScope: [],
  };

  const created = input.coordinator.CreateMission(
    {
      missionId: input.missionId,
      initialRevision: {
        revisionId,
        missionId: input.missionId,
        parentRevisionId: null,
        objective: `Triage SonarQube issues for ${input.sonarqubeProjectKey}`,
        targetRule: `pinned:${input.snapshot.commit}`,
        requiredTaskIds: [triageTaskId, reviewTaskId],
        requiredPropertyIds: [],
        policyId: input.policy.policyId,
        crewConfigDigest: input.crewConfigDigest,
        createdBy: input.humanActor,
        approvalId: null,
        priorEvidenceNote: null,
        createdAtUtc: new Date().toISOString(),
      },
      policy: input.policy,
      initialSnapshot: input.snapshot,
      initialTasks: [triageTask, reviewTask],
      initialSpecifications: [],
      initialProperties: [],
      initialWorkers: [{ workerId, status: "available", activeAttemptId: null }],
    },
    input.humanActor,
  );
  if (!created.ok) return created;

  const launched = input.coordinator.LaunchMission(input.missionId, input.humanActor);
  if (!launched.ok) return launched;

  const readied1 = input.coordinator.MarkTaskReady(input.missionId, triageTaskId, COORDINATOR_ACTOR);
  if (!readied1.ok) return readied1;

  const triageAttemptId = AsAttemptId("attempt-triage-1");
  const started1 = input.coordinator.BeginTaskAttempt(
    input.missionId,
    {
      taskId: triageTaskId,
      workerId,
      attemptId: triageAttemptId,
      leaseDurationMs: 60_000,
      inputDigest: SHA256Hex(`${input.snapshot.commit}:${input.sonarqubeProjectKey}`),
    },
    COORDINATOR_ACTOR,
  );
  if (!started1.ok) return started1;

  input.gateway.SetTaskPolicy(input.missionId, triageTaskId, {
    allowedCapabilities: ["read_sonarqube", "read_repository"],
    allowedReadPaths: [""],
    allowedWritePaths: [],
    allowedNetworkOrigins: input.policy.networkScope,
    maxToolCalls: 10,
    workspaceRoot: input.workspaceRoot,
  });

  const sonarRead = await input.gateway.Invoke({
    missionId: input.missionId,
    taskId: triageTaskId,
    attemptId: triageAttemptId,
    actor: TRIAGE_ACTOR,
    toolName: "sonarqube.search_issues",
    args: { projectKey: input.sonarqubeProjectKey, branch: input.sonarqubeBranch },
    targetUrls: [`https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(input.sonarqubeProjectKey)}`],
  });
  if (!sonarRead.ok) return sonarRead;

  const triageHandoff = SerializeCompactHandoff({
    snapshotCommit: input.snapshot.commit,
    sonarqubeProjectKey: input.sonarqubeProjectKey,
    sonarqubeOutput: sonarRead.value.output,
  });
  if (!triageHandoff.ok) return triageHandoff;

  const triagePrompt = [
    `Triage SonarQube issues for commit ${input.snapshot.commit} and project ${input.sonarqubeProjectKey}.`,
    WrapUntrustedData("sonarqube.search_issues", triageHandoff.value),
  ].join("\n\n");

  const submitted1 = await input.omegaRunner.SubmitAttemptRun({
    missionId: input.missionId,
    taskId: triageTaskId,
    attemptId: triageAttemptId,
    roleId: TRIAGE_ROLE_ID,
    prompt: triagePrompt,
  });
  if (!submitted1.ok) return submitted1;

  const observed1 = await input.omegaRunner.RunNextQueued();
  if (!observed1.ok) return observed1;
  if (observed1.value?.status !== "succeeded" || observed1.value.outputText === null) {
    input.coordinator.RejectTaskAttempt(
      input.missionId,
      triageTaskId,
      triageAttemptId,
      observed1.value?.error ?? "Triage Omega run did not succeed",
      false,
      COORDINATOR_ACTOR,
    );
    return Err(
      MakeError("recoverable_external", "TRIAGE_RUN_FAILED", "Triage Omega run did not produce output", {
        status: observed1.value?.status ?? "missing",
        reason: observed1.value?.error ?? "unknown",
      }),
    );
  }

  const parsedTriage = ParseTriageReport(observed1.value.outputText);
  if (!parsedTriage.ok) {
    input.coordinator.RejectTaskAttempt(
      input.missionId,
      triageTaskId,
      triageAttemptId,
      parsedTriage.error.message,
      false,
      COORDINATOR_ACTOR,
    );
    return parsedTriage;
  }
  if (parsedTriage.value.snapshotCommit !== input.snapshot.commit) {
    input.coordinator.RejectTaskAttempt(
      input.missionId,
      triageTaskId,
      triageAttemptId,
      "Triage report snapshotCommit does not match mission snapshot",
      false,
      COORDINATOR_ACTOR,
    );
    return Err(MakeError("integrity_failure", "TRIAGE_SNAPSHOT_MISMATCH", "Triage report commit mismatch"));
  }

  const triageArtifactId = AsArtifactId("artifact-triage-1");
  const triageBytes = new TextEncoder().encode(JSON.stringify(parsedTriage.value));
  const published1 = input.coordinator.PublishAndFinalizeArtifact(
    input.missionId,
    triageArtifactId,
    triageAttemptId,
    triageBytes,
    "application/json",
    COORDINATOR_ACTOR,
  );
  if (!published1.ok) return published1;

  const verified1 = input.coordinator.VerifyAttemptOutput(
    input.missionId,
    triageTaskId,
    triageAttemptId,
    triageArtifactId,
    true,
    COORDINATOR_ACTOR,
  );
  if (!verified1.ok) return verified1;

  const committed1 = input.coordinator.CommitTaskOutcome(
    input.missionId,
    triageTaskId,
    triageAttemptId,
    triageArtifactId,
    COORDINATOR_ACTOR,
  );
  if (!committed1.ok) return committed1;

  const readied2 = input.coordinator.MarkTaskReady(input.missionId, reviewTaskId, COORDINATOR_ACTOR);
  if (!readied2.ok) return readied2;

  const reviewAttemptId = AsAttemptId("attempt-review-1");
  const triageArtifactRecord = committed1.value.mission.artifacts[triageArtifactId];
  if (triageArtifactRecord === undefined) {
    return Err(MakeError("integrity_failure", "MISSING_TRIAGE_ARTIFACT", "Committed triage artifact missing"));
  }
  const durableTriageBytes = input.coordinator.ReadArtifactBytes(triageArtifactRecord.digest);
  if (!durableTriageBytes.ok) return durableTriageBytes;

  const started2 = input.coordinator.BeginTaskAttempt(
    input.missionId,
    {
      taskId: reviewTaskId,
      workerId,
      attemptId: reviewAttemptId,
      leaseDurationMs: 60_000,
      inputDigest: triageArtifactRecord.digest,
    },
    COORDINATOR_ACTOR,
  );
  if (!started2.ok) return started2;

  input.gateway.SetTaskPolicy(input.missionId, reviewTaskId, {
    allowedCapabilities: ["read_repository"],
    allowedReadPaths: [""],
    allowedWritePaths: [],
    allowedNetworkOrigins: [],
    maxToolCalls: 10,
    workspaceRoot: input.workspaceRoot,
  });

  const reviewPrompt = [
    `Independently review triage artifact ${triageArtifactId} (digest ${triageArtifactRecord.digest}).`,
    WrapUntrustedData("durable_triage_artifact", Buffer.from(durableTriageBytes.value).toString("utf8")),
  ].join("\n\n");

  const submitted2 = await input.omegaRunner.SubmitAttemptRun({
    missionId: input.missionId,
    taskId: reviewTaskId,
    attemptId: reviewAttemptId,
    roleId: REVIEWER_ROLE_ID,
    prompt: reviewPrompt,
  });
  if (!submitted2.ok) return submitted2;

  const observed2 = await input.omegaRunner.RunNextQueued();
  if (!observed2.ok) return observed2;
  if (observed2.value?.status !== "succeeded" || observed2.value.outputText === null) {
    input.coordinator.RejectTaskAttempt(
      input.missionId,
      reviewTaskId,
      reviewAttemptId,
      observed2.value?.error ?? "Review Omega run did not succeed",
      false,
      COORDINATOR_ACTOR,
    );
    return Err(
      MakeError("recoverable_external", "REVIEW_RUN_FAILED", "Review Omega run did not produce output", {
        status: observed2.value?.status ?? "missing",
        reason: observed2.value?.error ?? "unknown",
      }),
    );
  }

  const parsedReview = ParseReviewReport(observed2.value.outputText);
  if (!parsedReview.ok) {
    input.coordinator.RejectTaskAttempt(
      input.missionId,
      reviewTaskId,
      reviewAttemptId,
      parsedReview.error.message,
      false,
      COORDINATOR_ACTOR,
    );
    return parsedReview;
  }

  const reviewArtifactId = AsArtifactId("artifact-review-1");
  const reviewBytes = new TextEncoder().encode(JSON.stringify(parsedReview.value));
  const published2 = input.coordinator.PublishAndFinalizeArtifact(
    input.missionId,
    reviewArtifactId,
    reviewAttemptId,
    reviewBytes,
    "application/json",
    COORDINATOR_ACTOR,
  );
  if (!published2.ok) return published2;

  const verified2 = input.coordinator.VerifyAttemptOutput(
    input.missionId,
    reviewTaskId,
    reviewAttemptId,
    reviewArtifactId,
    true,
    COORDINATOR_ACTOR,
  );
  if (!verified2.ok) return verified2;

  const committed2 = input.coordinator.CommitTaskOutcome(
    input.missionId,
    reviewTaskId,
    reviewAttemptId,
    reviewArtifactId,
    COORDINATOR_ACTOR,
  );
  if (!committed2.ok) return committed2;

  return Ok({
    missionId: input.missionId,
    triageArtifactId,
    reviewArtifactId,
    triageOmegaRunId: submitted1.value.omegaRunId,
    reviewOmegaRunId: submitted2.value.omegaRunId,
    triageReport: parsedTriage.value,
    reviewReport: parsedReview.value,
    disagreementDetected: parsedReview.value.verdict !== "supported",
  });
}
