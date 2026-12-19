import type { ArtifactStore } from "../artifacts/artifact-store.ts";
import type { RunLogProjector } from "../events/run-log-projector.ts";
import type { MissionLedger, MissionSummary } from "../persistence/ledger/mission-ledger.ts";
import { SelectNextSchedulableAssignments, type ScheduledAssignment } from "../scheduler/task-scheduler.ts";
import {
  AbandonCodeChange,
  ActivePolicy,
  AddSupportingTasks,
  AuthorizeCodeChange,
  BeginCodeChangeExecution,
  AppendMissionEvent,
  ApplyMissionRevision,
  ProposeMissionRevision,
  BeginExternalOperation,
  BeginTaskAttempt,
  BuildMissionEvent,
  CancelMission,
  ClearMissionBlock,
  ClearTaskBlock,
  CommitTaskOutcome,
  ContinueMission,
  Err,
  ExtendTaskLease,
  FailMission,
  FinalizeArtifact,
  FinalizeMission,
  ForkSuccessorMission,
  HaltMissionBlocked,
  InitializeMission,
  LaunchMission,
  MakeError,
  MarkChangeReviewReady,
  MarkMissionWaiting,
  MarkTaskReady,
  Ok,
  OpenApprovalRequest,
  ProposeCodeChange,
  ReclaimExpiredLease,
  RecordCandidateCommit,
  RecordChangeCheckResult,
  RecordElapsedTime,
  RecordExternalReceipt,
  RecordFinding,
  RecordHumanDecision,
  RecordStagedArtifact,
  RecoverMission,
  RejectCodeChange,
  RejectTaskAttempt,
  ResumeFromWaiting,
  RevokeHumanDecision,
  SetFinalReport,
  SettleExternalOperation,
  SuspendMission,
  VerifyAttemptOutput,
  type Actor,
  type ApplyRevisionInput,
  type ProposeRevisionInput,
  type ApprovalId,
  type ApprovalRequest,
  type ApprovalRevocationId,
  type ArtifactId,
  type AttemptId,
  type AuthorizeCodeChangeInput,
  type BeginAttemptInput,
  type BeginExternalOperationInput,
  type CandidateCommit,
  type ChangeId,
  type ChangeProposal,
  type CheckResultInput,
  type Clock,
  type Digest,
  type FindingRecord,
  type InitializeMissionInput,
  type Mission,
  type MissionChange,
  type MissionEvent,
  type MissionId,
  type OperationId,
  type RecordDecisionInput,
  type RecoveryDecisions,
  type RecoveryObservations,
  type Result,
  type SpecId,
  type TaskDefinition,
  type TaskId,
  type WaitDependency,
} from "../state/index.ts";

export interface CoordinatorDependencies {
  readonly ledger: MissionLedger;
  readonly artifacts: ArtifactStore;
  readonly clock: Clock;
  readonly runLog?: RunLogProjector;
}

export class MissionCoordinator {
  private readonly ledger: MissionLedger;
  private readonly artifacts: ArtifactStore;
  private readonly clock: Clock;
  private readonly runLog: RunLogProjector | undefined;

  constructor(deps: CoordinatorDependencies) {
    this.ledger = deps.ledger;
    this.artifacts = deps.artifacts;
    this.clock = deps.clock;
    this.runLog = deps.runLog;
  }

  private CommitAndProject(result: Result<MissionChange>): Result<MissionChange> {
    if (!result.ok) {
      return result;
    }
    const committed = this.ledger.CommitChange(result.value.mission, result.value.event);
    if (!committed.ok) {
      return committed;
    }
    this.runLog?.Append(result.value.event);
    return result;
  }

  private RunOnMission(
    missionId: MissionId,
    fn: (mission: Mission) => Result<MissionChange>,
  ): Result<MissionChange> {
    const loaded = this.ledger.LoadMission(missionId);
    if (!loaded.ok) {
      return loaded;
    }
    return this.CommitAndProject(fn(loaded.value));
  }

  CreateMission(input: InitializeMissionInput, actor: Actor): Result<MissionChange> {
    return this.CommitAndProject(InitializeMission(input, actor, this.clock.Read()));
  }

  ForkSuccessorMission(
    predecessorMissionId: MissionId,
    input: Omit<InitializeMissionInput, "predecessor">,
    basis: string,
    actor: Actor,
  ): Result<MissionChange> {
    const pred = this.ledger.LoadMission(predecessorMissionId);
    if (!pred.ok) {
      return pred;
    }
    return this.CommitAndProject(ForkSuccessorMission(pred.value, input, basis, actor, this.clock.Read()));
  }

  InspectMission(missionId: MissionId): Result<Mission> {
    return this.ledger.LoadMission(missionId);
  }

  ListMissions(limit = 100, offset = 0): Result<readonly MissionSummary[]> {
    return this.ledger.ListMissions(limit, offset);
  }

  ListEvents(missionId: MissionId, limit = 200, offset = 0): Result<readonly MissionEvent[]> {
    return this.ledger.ListEvents(missionId, limit, offset);
  }

  LaunchMission(missionId: MissionId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => LaunchMission(m, actor, this.clock.Read()));
  }

  SuspendMission(missionId: MissionId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => SuspendMission(m, reason, actor, this.clock.Read()));
  }

  ContinueMission(missionId: MissionId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ContinueMission(m, actor, this.clock.Read()));
  }

  HaltMissionBlocked(missionId: MissionId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => HaltMissionBlocked(m, reason, actor, this.clock.Read()));
  }

  ClearMissionBlock(missionId: MissionId, resolutionBasis: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ClearMissionBlock(m, resolutionBasis, actor, this.clock.Read()));
  }

  MarkMissionWaiting(missionId: MissionId, dependency: WaitDependency, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => MarkMissionWaiting(m, dependency, actor, this.clock.Read()));
  }

  ResumeFromWaiting(missionId: MissionId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ResumeFromWaiting(m, reason, actor, this.clock.Read()));
  }

  CancelMission(missionId: MissionId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => CancelMission(m, reason, actor, this.clock.Read()));
  }

  FailMission(missionId: MissionId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => FailMission(m, reason, actor, this.clock.Read()));
  }

  FinalizeMission(missionId: MissionId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => FinalizeMission(m, actor, this.clock.Read()));
  }

  RecordElapsedTime(missionId: MissionId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RecordElapsedTime(m, actor, this.clock.Read()));
  }

  RecoverMission(
    missionId: MissionId,
    observations: RecoveryObservations,
    actor: Actor,
  ): Result<MissionChange & { readonly decisions: RecoveryDecisions }> {
    const loaded = this.ledger.LoadMission(missionId);
    if (!loaded.ok) {
      return loaded;
    }
    const recovered = RecoverMission(loaded.value, observations, actor, this.clock.Read());
    if (!recovered.ok) {
      return recovered;
    }
    const committed = this.CommitAndProject(Ok({ mission: recovered.value.mission, event: recovered.value.event }));
    return committed.ok ? recovered : committed;
  }

  AddSupportingTasks(missionId: MissionId, tasks: readonly TaskDefinition[], actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => AddSupportingTasks(m, tasks, actor, this.clock.Read()));
  }

  MarkTaskReady(missionId: MissionId, taskId: TaskId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => MarkTaskReady(m, taskId, actor, this.clock.Read()));
  }

  ClearTaskBlock(missionId: MissionId, taskId: TaskId, resolutionBasis: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ClearTaskBlock(m, taskId, resolutionBasis, actor, this.clock.Read()));
  }

  BeginTaskAttempt(missionId: MissionId, input: BeginAttemptInput, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => BeginTaskAttempt(m, input, actor, this.clock.Read()));
  }

  ExtendTaskLease(
    missionId: MissionId,
    taskId: TaskId,
    attemptId: AttemptId,
    extensionMs: number,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ExtendTaskLease(m, taskId, attemptId, extensionMs, actor, this.clock.Read()));
  }

  ReclaimExpiredLease(missionId: MissionId, taskId: TaskId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ReclaimExpiredLease(m, taskId, actor, this.clock.Read()));
  }

  PublishAndFinalizeArtifact(
    missionId: MissionId,
    artifactId: ArtifactId,
    attemptId: AttemptId,
    bytes: Uint8Array,
    mediaType: string,
    actor: Actor,
    specRevision?: SpecId | null,
  ): Result<MissionChange> {
    const loaded = this.ledger.LoadMission(missionId);
    if (!loaded.ok) {
      return loaded;
    }
    const policy = ActivePolicy(loaded.value);
    if (policy === undefined) {
      return Err(MakeError("invariant_violation", "MISSING_POLICY", "Active policy is missing"));
    }

    const published = this.artifacts.Publish(bytes, mediaType, {
      maxArtifactBytes: policy.maxArtifactBytes,
      allowedMediaTypes: policy.allowedMediaTypes,
    });
    if (!published.ok) {
      return published;
    }

    const staged = this.CommitAndProject(
      RecordStagedArtifact(
        loaded.value,
        {
          artifactId,
          attemptId,
          digest: published.value.digest,
          mediaType,
          sizeBytes: published.value.sizeBytes,
          specRevision: specRevision ?? null,
        },
        actor,
        this.clock.Read(),
      ),
    );
    if (!staged.ok) {
      return staged;
    }

    const verified = this.artifacts.Verify(published.value.digest);
    if (!verified.ok) {
      return verified;
    }

    return this.CommitAndProject(
      FinalizeArtifact(
        staged.value.mission,
        artifactId,
        published.value.digest,
        actor,
        this.clock.Read(),
        staged.value.event.eventId,
      ),
    );
  }

  VerifyAttemptOutput(
    missionId: MissionId,
    taskId: TaskId,
    attemptId: AttemptId,
    artifactId: ArtifactId,
    acceptancePassed: boolean,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) =>
      VerifyAttemptOutput(m, taskId, attemptId, artifactId, acceptancePassed, actor, this.clock.Read()),
    );
  }

  CommitTaskOutcome(
    missionId: MissionId,
    taskId: TaskId,
    attemptId: AttemptId,
    artifactId: ArtifactId,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) =>
      CommitTaskOutcome(m, taskId, attemptId, artifactId, actor, this.clock.Read()),
    );
  }

  RejectTaskAttempt(
    missionId: MissionId,
    taskId: TaskId,
    attemptId: AttemptId,
    reason: string,
    permanentFailure: boolean,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) =>
      RejectTaskAttempt(m, taskId, attemptId, reason, permanentFailure, actor, this.clock.Read()),
    );
  }

  SetFinalReport(missionId: MissionId, artifactId: ArtifactId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => SetFinalReport(m, artifactId, actor, this.clock.Read()));
  }

  OpenApprovalRequest(missionId: MissionId, request: ApprovalRequest, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => OpenApprovalRequest(m, request, actor, this.clock.Read()));
  }

  RecordHumanDecision(missionId: MissionId, input: RecordDecisionInput, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RecordHumanDecision(m, input, actor, this.clock.Read()));
  }

  RevokeHumanDecision(
    missionId: MissionId,
    revocationId: ApprovalRevocationId,
    approvalId: ApprovalId,
    reason: string,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) =>
      RevokeHumanDecision(m, revocationId, approvalId, reason, actor, this.clock.Read()),
    );
  }

  ProposeMissionRevision(missionId: MissionId, input: ProposeRevisionInput, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ProposeMissionRevision(m, input, actor, this.clock.Read()));
  }

  ApplyMissionRevision(missionId: MissionId, input: ApplyRevisionInput, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ApplyMissionRevision(m, input, actor, this.clock.Read()));
  }

  BeginExternalOperation(
    missionId: MissionId,
    input: BeginExternalOperationInput,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => BeginExternalOperation(m, input, actor, this.clock.Read()));
  }

  RecordExternalReceipt(
    missionId: MissionId,
    operationId: OperationId,
    receiptDigest: Digest,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RecordExternalReceipt(m, operationId, receiptDigest, actor, this.clock.Read()));
  }

  SettleExternalOperation(
    missionId: MissionId,
    operationId: OperationId,
    outcome: "reconciled" | "unknown" | "failed",
    note: string,
    receiptDigest: Digest | null,
    actor: Actor,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) =>
      SettleExternalOperation(m, operationId, outcome, note, receiptDigest, actor, this.clock.Read()),
    );
  }

  RecordFinding(missionId: MissionId, finding: FindingRecord, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RecordFinding(m, finding, actor, this.clock.Read()));
  }

  ProposeCodeChange(missionId: MissionId, proposal: ChangeProposal, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => ProposeCodeChange(m, proposal, actor, this.clock.Read()));
  }

  AuthorizeCodeChange(missionId: MissionId, input: AuthorizeCodeChangeInput, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => AuthorizeCodeChange(m, input, actor, this.clock.Read()));
  }

  BeginCodeChangeExecution(missionId: MissionId, changeId: ChangeId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => BeginCodeChangeExecution(m, changeId, actor, this.clock.Read()));
  }

  RecordCandidateCommit(missionId: MissionId, changeId: ChangeId, candidate: CandidateCommit, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RecordCandidateCommit(m, changeId, candidate, actor, this.clock.Read()));
  }

  RecordChangeCheckResult(missionId: MissionId, changeId: ChangeId, result: CheckResultInput, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RecordChangeCheckResult(m, changeId, result, actor, this.clock.Read()));
  }

  MarkChangeReviewReady(missionId: MissionId, changeId: ChangeId, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => MarkChangeReviewReady(m, changeId, actor, this.clock.Read()));
  }

  RejectCodeChange(missionId: MissionId, changeId: ChangeId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => RejectCodeChange(m, changeId, reason, actor, this.clock.Read()));
  }

  AbandonCodeChange(missionId: MissionId, changeId: ChangeId, reason: string, actor: Actor): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => AbandonCodeChange(m, changeId, reason, actor, this.clock.Read()));
  }

  RecordAuditEvent(
    missionId: MissionId,
    actor: Actor,
    kind: string,
    taskId: TaskId | null,
    attemptId: AttemptId | null,
    details: Readonly<Record<string, unknown>>,
  ): Result<MissionChange> {
    return this.RunOnMission(missionId, (m) => {
      const built = BuildMissionEvent(m, actor, this.clock.Read(), {
        kind,
        taskId,
        attemptId,
        previousStatus: m.status,
        nextStatus: m.status,
        details,
      });
      if (!built.ok) {
        return built;
      }
      return Ok(AppendMissionEvent(m, built.value));
    });
  }

  VerifyLedgerIntegrity(): Result<void> {
    return this.ledger.VerifyIntegrity();
  }

  CurrentIncarnation(): string {
    return this.clock.processIncarnation;
  }

  VerifyArtifact(digest: Digest): Result<boolean> {
    return this.artifacts.Verify(digest);
  }

  ReadArtifactBytes(digest: Digest): Result<Uint8Array> {
    return this.artifacts.Read(digest);
  }

  PlanSchedule(missionId: MissionId): Result<readonly ScheduledAssignment[]> {
    const loaded = this.ledger.LoadMission(missionId);
    if (!loaded.ok) {
      return loaded;
    }
    return Ok(SelectNextSchedulableAssignments(loaded.value));
  }
}
