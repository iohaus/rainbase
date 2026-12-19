import { CheckTaskBudgetWithinPolicy, ValidatePolicy } from "./budgets.ts";
import { Canonicalize, ComputeScopeDigest, SHA256Hex, type CanonicalValue } from "./canonical.ts";
import type { ClockReading } from "./clock.ts";
import { AppendMissionEvent, BuildMissionEvent, type MissionChange } from "./event-builder.ts";
import {
  AsApprovalUseId,
  type ApprovalId,
  type ApprovalRequestId,
  type ApprovalRevocationId,
  type Digest,
  type EventId,
} from "./ids.ts";
import { ActivePolicy, ContainsDependencyCycle, IsMissionFinished } from "./queries.ts";
import { ComputeEnvelopeDigest } from "./remediation-policy.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";
import type {
  Actor,
  ApprovalConsumption,
  ApprovalRecord,
  ApprovalScope,
  ApprovalRequest,
  ApprovalRevocation,
  DecisionValue,
  Mission,
  MissionRevision,
  RunPolicy,
} from "./types.ts";
import { TERMINAL_TASK_STATUSES } from "./types.ts";

export const MISSION_REVISION_ACTION = "mission_revision";
export const MAX_APPROVAL_DOCUMENT_BYTES = 65_536;

export function CheckApprovalDocument(scopeDocument: CanonicalValue, scopeDigest: Digest): Result<void> {
  const serialized = Canonicalize(scopeDocument);
  if (!serialized.ok) {
    return serialized;
  }
  if (Buffer.byteLength(serialized.value, "utf8") > MAX_APPROVAL_DOCUMENT_BYTES) {
    return Err(
      MakeError("resource_limit", "APPROVAL_DOCUMENT_TOO_LARGE", `An approval scope document is at most ${String(MAX_APPROVAL_DOCUMENT_BYTES)} bytes`),
    );
  }
  if (SHA256Hex(serialized.value) !== scopeDigest) {
    return Err(MakeError("integrity_failure", "APPROVAL_DOCUMENT_MISMATCH", "Approval scope document does not hash to the scope digest"));
  }
  return Ok(undefined);
}

export function CheckApprovalValidity(
  mission: Mission,
  approvalId: ApprovalId,
  expectedActionKind: string,
  expectedScopeDigest: Digest,
  expectedTargets: readonly string[],
  clock: ClockReading,
): Result<ApprovalRecord> {
  const approval = mission.approvals[approvalId];
  if (approval === undefined) {
    return Err(MakeError("authorization_violation", "UNKNOWN_APPROVAL", `Approval ${approvalId} does not exist`));
  }
  if (approval.missionId !== mission.missionId) {
    return Err(MakeError("authorization_violation", "APPROVAL_MISSION_MISMATCH", "Approval belongs to a different mission"));
  }
  if (approval.revisionId !== mission.currentRevisionId) {
    return Err(
      MakeError("authorization_violation", "APPROVAL_REVISION_MISMATCH", "Approval is bound to a different mission revision"),
    );
  }
  if (approval.decision !== "approved") {
    return Err(
      MakeError("authorization_violation", "APPROVAL_NOT_GRANTED", `Approval decision is ${approval.decision}`),
    );
  }
  if (approval.actionKind !== expectedActionKind) {
    return Err(MakeError("authorization_violation", "APPROVAL_ACTION_MISMATCH", "Approval action kind does not match"));
  }
  if (approval.scopeDigest !== expectedScopeDigest) {
    return Err(MakeError("authorization_violation", "APPROVAL_SCOPE_MISMATCH", "Approval scope digest does not match"));
  }
  const actualTargets = [...approval.targetRefs].sort((left, right) => left.localeCompare(right));
  const wantedTargets = [...expectedTargets].sort((left, right) => left.localeCompare(right));
  if (actualTargets.length !== wantedTargets.length || actualTargets.some((t, i) => t !== wantedTargets[i])) {
    return Err(MakeError("authorization_violation", "APPROVAL_TARGET_MISMATCH", "Approval target references do not match"));
  }
  if (approval.expiresAtUtc !== null && Date.parse(clock.wallClockUtc) > Date.parse(approval.expiresAtUtc)) {
    return Err(MakeError("authorization_violation", "APPROVAL_EXPIRED", "Approval has expired"));
  }
  if (mission.approvalRevocations.some((rev) => rev.approvalId === approvalId)) {
    return Err(MakeError("authorization_violation", "APPROVAL_REVOKED", "Approval has been revoked"));
  }
  const request = mission.approvalRequests[approval.requestId];
  if (request?.singleUse && mission.approvalConsumptions.some((use) => use.approvalId === approvalId)) {
    return Err(MakeError("authorization_violation", "APPROVAL_ALREADY_USED", "Single-use approval cannot be replayed"));
  }
  return Ok(approval);
}

export function OpenApprovalRequest(
  mission: Mission,
  request: ApprovalRequest,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_FINISHED", "Cannot request approval on finished mission"));
  }
  if (request.missionId !== mission.missionId || request.revisionId !== mission.currentRevisionId) {
    return Err(MakeError("invalid_input", "REQUEST_SCOPE_MISMATCH", "Approval request mission or revision mismatch"));
  }
  if (mission.approvalRequests[request.requestId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_APPROVAL_REQUEST", `Request ${request.requestId} already exists`));
  }
  const document = CheckApprovalDocument(request.scopeDocument, request.scopeDigest);
  if (!document.ok) {
    return document;
  }
  const nextMission: Mission = {
    ...mission,
    approvalRequests: { ...mission.approvalRequests, [request.requestId]: request },
    needsHumanDecision: mission.needsHumanDecision || request.blocking,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "approval_requested",
    causationId,
    previousStatus: mission.status,
    nextStatus: mission.status,
    details: {
      requestId: request.requestId,
      actionKind: request.actionKind,
      scopeDigest: request.scopeDigest,
      blocking: request.blocking,
    },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export interface RecordDecisionInput {
  readonly approvalId: ApprovalId;
  readonly requestId: ApprovalRequestId;
  readonly decision: DecisionValue;
  readonly expiresAtUtc: string | null;
}

export function RecordHumanDecision(
  mission: Mission,
  input: RecordDecisionInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (actor.role !== "human") {
    return Err(
      MakeError("authorization_violation", "HUMAN_APPROVER_REQUIRED", "Only an authenticated human actor can record a decision"),
    );
  }
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_FINISHED", "Cannot resolve approval on finished mission"));
  }
  const request = mission.approvalRequests[input.requestId];
  const policy = ActivePolicy(mission);
  if (request === undefined || policy === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_APPROVAL_REQUEST", `Request ${input.requestId} does not exist`));
  }
  if (request.revisionId !== mission.currentRevisionId) {
    return Err(MakeError("authorization_violation", "REQUEST_SUPERSEDED", "Request belongs to an older revision"));
  }
  if (mission.approvals[input.approvalId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_APPROVAL_ID", `Approval ${input.approvalId} already exists`));
  }
  if (Object.values(mission.approvals).some((a) => a.requestId === request.requestId)) {
    return Err(MakeError("domain_outcome", "REQUEST_ALREADY_DECIDED", `Request ${request.requestId} already has a decision`));
  }
  if (request.expiresAtUtc !== null && Date.parse(clock.wallClockUtc) > Date.parse(request.expiresAtUtc)) {
    return Err(MakeError("authorization_violation", "REQUEST_EXPIRED", "Approval request has expired"));
  }

  const record: ApprovalRecord = {
    approvalId: input.approvalId,
    requestId: request.requestId,
    missionId: mission.missionId,
    revisionId: request.revisionId,
    requestedBy: request.requestedBy,
    approverId: actor.actorId,
    decision: input.decision,
    actionKind: request.actionKind,
    scopeDigest: request.scopeDigest,
    targetRefs: request.targetRefs,
    policyId: policy.policyId,
    requestedAtUtc: request.createdAtUtc,
    decidedAtUtc: clock.wallClockUtc,
    expiresAtUtc: input.expiresAtUtc,
  };

  const nextApprovals: Readonly<Record<string, ApprovalRecord>> = {
    ...mission.approvals,
    [record.approvalId]: record,
  };
  const remainingBlocking = Object.values(mission.approvalRequests).some((req) => {
    if (!req.blocking || req.revisionId !== mission.currentRevisionId) {
      return false;
    }
    return !Object.values(nextApprovals).some((dec) => dec.requestId === req.requestId);
  });

  const nextMission: Mission = {
    ...mission,
    approvals: nextApprovals,
    needsHumanDecision: remainingBlocking,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "approval_decided",
    causationId,
    approvalId: record.approvalId,
    previousStatus: mission.status,
    nextStatus: mission.status,
    details: { requestId: request.requestId, decision: input.decision, remainingBlocking },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RevokeHumanDecision(
  mission: Mission,
  revocationId: ApprovalRevocationId,
  approvalId: ApprovalId,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (actor.role !== "human") {
    return Err(MakeError("authorization_violation", "HUMAN_REQUIRED", "Only an authenticated human actor can revoke an approval"));
  }
  if (mission.approvals[approvalId] === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_APPROVAL", `Approval ${approvalId} does not exist`));
  }
  if (mission.approvalRevocations.some((rev) => rev.revocationId === revocationId)) {
    return Err(MakeError("invalid_input", "DUPLICATE_REVOCATION_ID", `Revocation ${revocationId} already exists`));
  }
  const revocation: ApprovalRevocation = {
    revocationId,
    approvalId,
    actorId: actor.actorId,
    reason,
    revokedAtUtc: clock.wallClockUtc,
  };
  const nextMission: Mission = {
    ...mission,
    approvalRevocations: [...mission.approvalRevocations, revocation],
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "approval_revoked",
    causationId,
    approvalId,
    details: { revocationId, reason },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export interface ApplyRevisionInput {
  readonly nextRevision: MissionRevision;
  readonly approvalId: ApprovalId;
  readonly newPolicy?: RunPolicy | undefined;
}

export interface ProposeRevisionInput {
  readonly requestId: ApprovalRequestId;
  readonly nextRevision: MissionRevision;
  readonly newPolicy?: RunPolicy | undefined;
  readonly rationale: string;
  readonly expiresAtUtc: string | null;
}

export function ProposeMissionRevision(
  mission: Mission,
  input: ProposeRevisionInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const { nextRevision } = input;
  if (nextRevision.missionId !== mission.missionId) {
    return Err(MakeError("invalid_input", "REVISION_MISSION_MISMATCH", "Revision missionId does not match"));
  }
  if (nextRevision.parentRevisionId !== mission.currentRevisionId) {
    return Err(MakeError("domain_outcome", "PARENT_REVISION_MISMATCH", "Parent revision must equal currentRevisionId"));
  }
  const policy = input.newPolicy ?? mission.policies[nextRevision.policyId];
  if (policy === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_POLICY", `Policy ${nextRevision.policyId} does not exist`));
  }
  const scope = RevisionApprovalScopeFor(nextRevision, policy);
  if (!scope.ok) {
    return scope;
  }
  return OpenApprovalRequest(
    mission,
    {
      requestId: input.requestId,
      missionId: mission.missionId,
      revisionId: mission.currentRevisionId,
      requestedBy: actor,
      actionKind: scope.value.actionKind,
      scopeDigest: scope.value.scopeDigest,
      scopeDocument: scope.value.scopeDocument,
      targetRefs: scope.value.targetRefs,
      rationale: input.rationale,
      blocking: true,
      singleUse: true,
      createdAtUtc: clock.wallClockUtc,
      expiresAtUtc: input.expiresAtUtc,
    },
    actor,
    clock,
    causationId,
  );
}

export function RevisionApprovalScopeFor(revision: MissionRevision, policy: RunPolicy): Result<ApprovalScope> {
  const envelopeDigest = policy.remediation === null ? null : ComputeEnvelopeDigest(policy.remediation);
  if (envelopeDigest !== null && !envelopeDigest.ok) {
    return envelopeDigest;
  }
  const canonicalPolicy: CanonicalValue = {
    allowDynamicPlanning: policy.allowDynamicPlanning,
    allowedMediaTypes: Sorted(policy.allowedMediaTypes),
    artifactLimit: policy.artifactLimit,
    checkerCpuLimit: policy.checkerCpuLimit,
    checkerMemoryMb: policy.checkerMemoryMb,
    checkerTimeoutMs: policy.checkerTimeoutMs,
    delegationLimit: policy.delegationLimit,
    evidenceRuleSet: policy.evidenceRuleSet,
    maxArtifactBytes: policy.maxArtifactBytes,
    maxEvidenceGapSeconds: policy.maxEvidenceGapSeconds,
    missionDeadlineMs: policy.missionDeadlineMs,
    networkScope: Sorted(policy.networkScope),
    policyId: policy.policyId,
    remediationEnvelopeDigest: envelopeDigest === null ? null : envelopeDigest.value,
    retryLimit: policy.retryLimit,
    taskTimeoutMs: policy.taskTimeoutMs,
    tokenBudget: policy.tokenBudget,
    workerLimit: policy.workerLimit,
    writeScope: Sorted(policy.writeScope),
  };
  const canonicalRevision: CanonicalValue = {
    createdAtUtc: revision.createdAtUtc,
    createdBy: { actorId: revision.createdBy.actorId, role: revision.createdBy.role },
    crewConfigDigest: revision.crewConfigDigest,
    missionId: revision.missionId,
    objective: revision.objective,
    parentRevisionId: revision.parentRevisionId,
    policyId: revision.policyId,
    priorEvidenceNote: revision.priorEvidenceNote,
    requiredPropertyIds: Sorted(revision.requiredPropertyIds),
    requiredTaskIds: Sorted(revision.requiredTaskIds),
    revisionId: revision.revisionId,
    targetRule: revision.targetRule,
  };
  const scopeDocument: CanonicalValue = { policy: canonicalPolicy, revision: canonicalRevision };
  const digest = ComputeScopeDigest(scopeDocument);
  if (!digest.ok) {
    return digest;
  }
  return Ok({ actionKind: MISSION_REVISION_ACTION, scopeDigest: digest.value, scopeDocument, targetRefs: [revision.revisionId] });
}

function Sorted(values: readonly string[]): readonly string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function ResolveRevisionPolicy(mission: Mission, revision: MissionRevision, newPolicy: RunPolicy | undefined): Result<RunPolicy> {
  if (newPolicy === undefined) {
    const existing = mission.policies[revision.policyId];
    if (existing === undefined) {
      return Err(MakeError("invalid_input", "UNKNOWN_POLICY", `Policy ${revision.policyId} does not exist`));
    }
    return Ok(existing);
  }
  if (mission.policies[newPolicy.policyId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_POLICY_ID", `Policy ${newPolicy.policyId} already exists and cannot be replaced`));
  }
  if (revision.policyId !== newPolicy.policyId) {
    return Err(MakeError("invalid_input", "POLICY_MISMATCH", "A new policy must be the policy the revision selects"));
  }
  return ValidatePolicy(newPolicy);
}

export function ApplyMissionRevision(
  mission: Mission,
  input: ApplyRevisionInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_FINISHED", `Cannot revise finished mission (${mission.status})`));
  }
  const { nextRevision } = input;
  if (nextRevision.missionId !== mission.missionId) {
    return Err(MakeError("invalid_input", "REVISION_MISSION_MISMATCH", "Revision missionId does not match"));
  }
  if (mission.revisions[nextRevision.revisionId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_REVISION_ID", `Revision ${nextRevision.revisionId} already exists`));
  }
  if (nextRevision.parentRevisionId !== mission.currentRevisionId) {
    return Err(MakeError("domain_outcome", "PARENT_REVISION_MISMATCH", "Parent revision must equal currentRevisionId"));
  }
  if (nextRevision.approvalId !== input.approvalId) {
    return Err(MakeError("invalid_input", "REVISION_APPROVAL_MISMATCH", "Revision approvalId must match supplied approvalId"));
  }
  if (nextRevision.priorEvidenceNote === null || nextRevision.priorEvidenceNote.trim().length === 0) {
    return Err(MakeError("invalid_input", "MISSING_PRIOR_EVIDENCE_NOTE", "Revision requires explicit priorEvidenceNote"));
  }

  const policy = ResolveRevisionPolicy(mission, nextRevision, input.newPolicy);
  if (!policy.ok) {
    return policy;
  }
  for (const task of Object.values(mission.tasks)) {
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      continue;
    }
    const withinPolicy = CheckTaskBudgetWithinPolicy(task.budget, policy.value);
    if (!withinPolicy.ok) {
      return withinPolicy;
    }
  }
  const scope = RevisionApprovalScopeFor(nextRevision, policy.value);
  if (!scope.ok) {
    return scope;
  }
  const approvalCheck = CheckApprovalValidity(mission, input.approvalId, scope.value.actionKind, scope.value.scopeDigest, scope.value.targetRefs, clock);
  if (!approvalCheck.ok) {
    return approvalCheck;
  }
  const nextPolicies: Readonly<Record<string, RunPolicy>> = { ...mission.policies, [policy.value.policyId]: policy.value };

  for (const taskId of nextRevision.requiredTaskIds) {
    if (mission.tasks[taskId] === undefined) {
      return Err(MakeError("invalid_input", "UNDEFINED_REQUIRED_TASK", `Required task ${taskId} is not defined`));
    }
  }
  for (const propertyId of nextRevision.requiredPropertyIds) {
    if (mission.properties[propertyId] === undefined) {
      return Err(MakeError("invalid_input", "UNDEFINED_REQUIRED_PROPERTY", `Required property ${propertyId} is not defined`));
    }
  }
  if (ContainsDependencyCycle(mission.tasks)) {
    return Err(MakeError("invariant_violation", "CYCLIC_TASK_GRAPH", "Task graph contains a cycle"));
  }

  const provisional: Mission = {
    ...mission,
    revisions: { ...mission.revisions, [nextRevision.revisionId]: nextRevision },
    currentRevisionId: nextRevision.revisionId,
    policies: nextPolicies,
  };
  const eventResult = BuildMissionEvent(provisional, actor, clock, {
    kind: "mission_revised",
    causationId,
    approvalId: input.approvalId,
    previousStatus: mission.currentRevisionId,
    nextStatus: nextRevision.revisionId,
    details: {
      parentRevisionId: mission.currentRevisionId,
      newRevisionId: nextRevision.revisionId,
      priorEvidenceNote: nextRevision.priorEvidenceNote,
      revisionScopeDigest: scope.value.scopeDigest,
    },
  });
  if (!eventResult.ok) {
    return eventResult;
  }

  const consumption: ApprovalConsumption = {
    useId: AsApprovalUseId(`${input.approvalId}:use:${eventResult.value.eventId}`),
    approvalId: input.approvalId,
    eventId: eventResult.value.eventId,
    actionDigest: scope.value.scopeDigest,
    consumedAtUtc: clock.wallClockUtc,
  };
  const finalMission: Mission = {
    ...provisional,
    approvalConsumptions: [...mission.approvalConsumptions, consumption],
  };
  return Ok(AppendMissionEvent(finalMission, eventResult.value));
}
