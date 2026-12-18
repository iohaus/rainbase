import { CheckApprovalValidity } from "./approval-ops.ts";
import type { ClockReading } from "./clock.ts";
import { AppendMissionEvent, BuildMissionEvent, type MissionChange } from "./event-builder.ts";
import type {
  ApprovalId,
  ArtifactId,
  AttemptId,
  ChangeId,
  Digest,
  EventId,
  OperationId,
  TaskId,
} from "./ids.ts";
import { HoldsActiveLease } from "./queries.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";
import type {
  Actor,
  AttemptRecord,
  ChangeCheckSummary,
  ChangeRecord,
  ChangeStatus,
  ExternalOperationRecord,
  FindingRecord,
  Mission,
  SpecificationRecord,
  VerificationRecord,
} from "./types.ts";

export interface BeginExternalOperationInput {
  readonly operationId: OperationId;
  readonly operationKey: Digest;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly kind: string;
  readonly externalSystem: string;
  readonly requestDigest: Digest;
  readonly idempotencyKey: string;
}

export function BeginExternalOperation(
  mission: Mission,
  input: BeginExternalOperationInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const attempt = mission.attempts[input.attemptId];
  if (attempt?.taskId !== input.taskId) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", "Attempt does not exist for task"));
  }
  if (attempt.status !== "running" || !HoldsActiveLease(mission, input.taskId, attempt)) {
    return Err(MakeError("authorization_violation", "ATTEMPT_NOT_AUTHORIZED", "Attempt is not active or holds a stale lease"));
  }
  const existingUnknown = Object.values(mission.externalOperations).find(
    (op) => op.operationKey === input.operationKey && op.status === "unknown",
  );
  if (existingUnknown !== undefined) {
    return Err(
      MakeError(
        "unknown_external",
        "UNKNOWN_OPERATION_BLOCKS_RETRY",
        `External operation ${existingUnknown.operationId} has unknown outcome and must be settled first`,
      ),
    );
  }
  const existing = mission.externalOperations[input.operationId];
  if (existing !== undefined && existing.operationKey !== input.operationKey) {
    return Err(MakeError("integrity_failure", "OPERATION_KEY_MISMATCH", "Existing operation has a different operationKey"));
  }
  const op: ExternalOperationRecord = {
    operationId: input.operationId,
    operationKey: input.operationKey,
    taskId: input.taskId,
    attemptId: input.attemptId,
    kind: input.kind,
    externalSystem: input.externalSystem,
    requestDigest: input.requestDigest,
    idempotencyKey: input.idempotencyKey,
    status: "requested",
    receiptDigest: null,
    note: null,
  };
  const updatedAttempt: AttemptRecord = attempt.externalOperationIds.includes(input.operationId)
    ? attempt
    : { ...attempt, externalOperationIds: [...attempt.externalOperationIds, input.operationId] };

  const nextMission: Mission = {
    ...mission,
    externalOperations: { ...mission.externalOperations, [input.operationId]: op },
    attempts: { ...mission.attempts, [input.attemptId]: updatedAttempt },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "external_operation_requested",
    taskId: input.taskId,
    attemptId: input.attemptId,
    externalOperationId: input.operationId,
    causationId,
    previousStatus: existing?.status ?? null,
    nextStatus: "requested",
    details: { operationKey: input.operationKey, externalSystem: input.externalSystem, kind: input.kind },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RecordExternalReceipt(
  mission: Mission,
  operationId: OperationId,
  receiptDigest: Digest,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const op = mission.externalOperations[operationId];
  if (op === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_OPERATION", `Operation ${operationId} does not exist`));
  }
  if (op.status !== "requested") {
    return Err(MakeError("domain_outcome", "INVALID_OPERATION_STATUS", `Operation ${operationId} is ${op.status}`));
  }
  const nextMission: Mission = {
    ...mission,
    externalOperations: {
      ...mission.externalOperations,
      [operationId]: { ...op, status: "completed", receiptDigest },
    },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "external_operation_completed",
    taskId: op.taskId,
    attemptId: op.attemptId,
    externalOperationId: operationId,
    causationId,
    previousStatus: "requested",
    nextStatus: "completed",
    details: { receiptDigest },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function SettleExternalOperation(
  mission: Mission,
  operationId: OperationId,
  outcome: "reconciled" | "unknown" | "failed",
  note: string,
  receiptDigest: Digest | null,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const op = mission.externalOperations[operationId];
  if (op === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_OPERATION", `Operation ${operationId} does not exist`));
  }
  if (op.status !== "requested" && op.status !== "unknown" && op.status !== "completed") {
    return Err(MakeError("domain_outcome", "INVALID_OPERATION_STATUS", `Cannot settle operation in status ${op.status}`));
  }
  if (outcome === "reconciled" && receiptDigest === null && op.receiptDigest === null) {
    return Err(MakeError("integrity_failure", "MISSING_RECEIPT", "Reconciling an external operation requires receipt evidence"));
  }
  const settled: ExternalOperationRecord = {
    ...op,
    status: outcome,
    receiptDigest: receiptDigest ?? op.receiptDigest,
    note,
  };
  const nextMission: Mission = {
    ...mission,
    externalOperations: { ...mission.externalOperations, [operationId]: settled },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "external_operation_settled",
    taskId: op.taskId,
    attemptId: op.attemptId,
    externalOperationId: operationId,
    causationId,
    previousStatus: op.status,
    nextStatus: outcome,
    details: { note, receiptDigest: settled.receiptDigest },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RecordSpecification(
  mission: Mission,
  spec: SpecificationRecord,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.specifications[spec.specId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_SPEC_ID", `Specification ${spec.specId} already exists`));
  }
  if (mission.snapshots[spec.snapshotId] === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_SNAPSHOT", `Snapshot ${spec.snapshotId} does not exist`));
  }
  if (mission.artifacts[spec.artifactId]?.status !== "durable") {
    return Err(MakeError("integrity_failure", "SPEC_ARTIFACT_NOT_DURABLE", "Specification artifact must be durable"));
  }
  if (spec.createdInRevision !== mission.currentRevisionId) {
    return Err(MakeError("invalid_input", "SPEC_REVISION_MISMATCH", "Specification revision does not match current mission revision"));
  }
  if (spec.parentRevision !== null && mission.specifications[spec.parentRevision] === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_PARENT_SPEC", `Parent spec ${spec.parentRevision} does not exist`));
  }
  const nextSpecs: Record<string, SpecificationRecord> = { ...mission.specifications };
  if (spec.parentRevision !== null) {
    const parent = nextSpecs[spec.parentRevision];
    if (parent !== undefined) {
      nextSpecs[spec.parentRevision] = { ...parent, superseded: true };
    }
  }
  nextSpecs[spec.specId] = { ...spec, superseded: false };

  const nextMission: Mission = { ...mission, specifications: nextSpecs };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "specification_recorded",
    causationId,
    inputArtifactIds: [spec.artifactId],
    details: { specId: spec.specId, parentRevision: spec.parentRevision, snapshotId: spec.snapshotId },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RecordVerificationResult(
  mission: Mission,
  verification: VerificationRecord,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.verifications[verification.verificationId] !== undefined) {
    return Err(
      MakeError("invalid_input", "DUPLICATE_VERIFICATION_ID", `Verification ${verification.verificationId} already exists`),
    );
  }
  if (mission.snapshots[verification.snapshotId] === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_SNAPSHOT", `Snapshot ${verification.snapshotId} does not exist`));
  }
  const spec = mission.specifications[verification.specId];
  if (spec === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_SPEC", `Spec ${verification.specId} does not exist`));
  }
  if (spec.snapshotId !== verification.snapshotId) {
    return Err(MakeError("integrity_failure", "SNAPSHOT_MISMATCH", "Verification snapshot must match specification snapshot"));
  }
  if (mission.properties[verification.propertyId] === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_PROPERTY", `Property ${verification.propertyId} does not exist`));
  }
  if (mission.artifacts[verification.rawOutputArtifactId]?.status !== "durable") {
    return Err(MakeError("integrity_failure", "RAW_OUTPUT_NOT_DURABLE", "Verification raw output artifact must be durable"));
  }
  if (
    verification.counterexampleArtifactId !== null &&
    mission.artifacts[verification.counterexampleArtifactId]?.status !== "durable"
  ) {
    return Err(MakeError("integrity_failure", "COUNTEREXAMPLE_NOT_DURABLE", "Counterexample artifact must be durable"));
  }
  if (
    verification.status === "pass" &&
    (!verification.completedCleanly || !verification.outputValid || !verification.inputsMatched)
  ) {
    return Err(
      MakeError("integrity_failure", "UNSUPPORTED_PASS", "Pass requires completedCleanly, outputValid, and inputsMatched"),
    );
  }
  if (verification.createdInRevision !== mission.currentRevisionId) {
    return Err(MakeError("invalid_input", "VERIFICATION_REVISION_MISMATCH", "Verification revision mismatch"));
  }

  const nextMission: Mission = {
    ...mission,
    verifications: { ...mission.verifications, [verification.verificationId]: verification },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "verification_recorded",
    causationId,
    outputArtifactIds:
      verification.counterexampleArtifactId !== null
        ? [verification.rawOutputArtifactId, verification.counterexampleArtifactId]
        : [verification.rawOutputArtifactId],
    details: {
      verificationId: verification.verificationId,
      propertyId: verification.propertyId,
      status: verification.status,
      checker: verification.checker,
    },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RecordFinding(
  mission: Mission,
  finding: FindingRecord,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.snapshots[finding.snapshotId] === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_SNAPSHOT", `Snapshot ${finding.snapshotId} does not exist`));
  }
  if (finding.status === "confirmed" && finding.evidenceArtifactIds.length === 0) {
    return Err(MakeError("integrity_failure", "FINDING_WITHOUT_EVIDENCE", "Confirmed finding requires durable evidence"));
  }
  for (const artifactId of finding.evidenceArtifactIds) {
    const artifact = mission.artifacts[artifactId];
    if (artifact?.status !== "durable") {
      return Err(MakeError("integrity_failure", "EVIDENCE_NOT_DURABLE", `Artifact ${artifactId} is not durable`));
    }
    if (artifact.snapshotId !== finding.snapshotId) {
      return Err(MakeError("integrity_failure", "SNAPSHOT_MISMATCH", `Artifact ${artifactId} belongs to a different snapshot`));
    }
  }
  if (
    finding.reproductionArtifactId !== null &&
    mission.artifacts[finding.reproductionArtifactId]?.status !== "durable"
  ) {
    return Err(MakeError("integrity_failure", "REPRO_NOT_DURABLE", "Reproduction artifact must be durable"));
  }

  const nextMission: Mission = {
    ...mission,
    findings: { ...mission.findings, [finding.findingId]: finding },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "finding_recorded",
    causationId,
    inputArtifactIds: finding.evidenceArtifactIds,
    details: { findingId: finding.findingId, status: finding.status, outcome: finding.outcome },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export interface AuthorizeCodeChangeInput {
  readonly change: ChangeRecord;
  readonly scopeDigest: Digest;
  readonly approvalId: ApprovalId | null;
  readonly withinPreApprovedPolicy: boolean;
}

export function AuthorizeCodeChange(
  mission: Mission,
  input: AuthorizeCodeChangeInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const { change } = input;
  if (mission.changes[change.changeId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_CHANGE_ID", `Change ${change.changeId} already exists`));
  }
  const finding = mission.findings[change.findingId];
  if (finding?.status !== "confirmed") {
    return Err(MakeError("domain_outcome", "FINDING_NOT_CONFIRMED", "Change must reference a confirmed finding"));
  }
  if (mission.snapshots[change.snapshotId] === undefined || finding.snapshotId !== change.snapshotId) {
    return Err(MakeError("integrity_failure", "CHANGE_SNAPSHOT_MISMATCH", "Change snapshot must match confirmed finding snapshot"));
  }
  if (change.permittedPaths.length === 0) {
    return Err(MakeError("invalid_input", "EMPTY_PERMITTED_PATHS", "Change must declare permitted paths"));
  }
  if (!input.withinPreApprovedPolicy) {
    if (input.approvalId === null) {
      return Err(MakeError("authorization_violation", "APPROVAL_REQUIRED", "Change requires human approval outside policy envelope"));
    }
    const approvalCheck = CheckApprovalValidity(
      mission,
      input.approvalId,
      "change_authorization",
      input.scopeDigest,
      [change.changeId],
      clock,
    );
    if (!approvalCheck.ok) {
      return approvalCheck;
    }
  }

  const authorized: ChangeRecord = {
    ...change,
    status: "authorized",
    authorizationApprovalId: input.approvalId,
  };
  const nextMission: Mission = {
    ...mission,
    changes: { ...mission.changes, [change.changeId]: authorized },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "code_change_authorized",
    causationId,
    approvalId: input.approvalId,
    previousStatus: "proposed",
    nextStatus: "authorized",
    details: { changeId: change.changeId, findingId: change.findingId, withinPreApprovedPolicy: input.withinPreApprovedPolicy },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function TransitionCodeChange(
  mission: Mission,
  changeId: ChangeId,
  targetStatus: ChangeStatus,
  checkSummary: ChangeCheckSummary | null,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const change = mission.changes[changeId];
  if (change === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_CHANGE", `Change ${changeId} does not exist`));
  }
  const allowed: Readonly<Record<ChangeStatus, readonly ChangeStatus[]>> = {
    proposed: ["authorized", "rejected", "abandoned"],
    authorized: ["executing", "rejected", "abandoned"],
    executing: ["validating", "rejected", "abandoned"],
    validating: ["review_ready", "rejected", "abandoned"],
    review_ready: ["abandoned"],
    rejected: [],
    abandoned: [],
  };
  if (!allowed[change.status].includes(targetStatus)) {
    return Err(MakeError("domain_outcome", "INVALID_CHANGE_TRANSITION", `Cannot transition change from ${change.status} to ${targetStatus}`));
  }
  if (targetStatus === "review_ready") {
    if (checkSummary === null) {
      return Err(MakeError("integrity_failure", "MISSING_CHECK_SUMMARY", "Review readiness requires validation evidence"));
    }
    const commitValid = /^[a-f0-9]{40}$/.test(checkSummary.candidateCommit);
    const gateBound = checkSummary.qualityGateCommit === checkSummary.candidateCommit;
    if (
      !commitValid ||
      !checkSummary.diffWithinPermittedPaths ||
      !checkSummary.requiredTestsPassed ||
      !checkSummary.formalChecksPassed ||
      !gateBound ||
      !checkSummary.qualityGatePassed ||
      !checkSummary.provenanceVerified
    ) {
      return Err(MakeError("domain_outcome", "REVIEW_GATES_UNMET", "All candidate validation gates must pass before review_ready"));
    }
  }

  const updated: ChangeRecord = {
    ...change,
    status: targetStatus,
    candidateCommit: checkSummary?.candidateCommit ?? change.candidateCommit,
    checkSummary: checkSummary ?? change.checkSummary,
  };
  const nextMission: Mission = {
    ...mission,
    changes: { ...mission.changes, [changeId]: updated },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "code_change_transitioned",
    causationId,
    previousStatus: change.status,
    nextStatus: targetStatus,
    details: { changeId, candidateCommit: updated.candidateCommit },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function SetFinalReport(
  mission: Mission,
  artifactId: ArtifactId,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.artifacts[artifactId]?.status !== "durable") {
    return Err(MakeError("integrity_failure", "REPORT_ARTIFACT_NOT_DURABLE", `Report artifact ${artifactId} must be durable`));
  }
  const nextMission: Mission = {
    ...mission,
    finalReportArtifactId: artifactId,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "final_report_attached",
    causationId,
    outputArtifactIds: [artifactId],
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}
