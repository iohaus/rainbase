import { z } from "zod";
import type { CanonicalValue, TaskInputRef } from "./canonical.ts";
import type {
  ChangeCheckKind,
  DeclaredRisk,
  RemediationClass,
  RemediationEnvelope,
} from "./remediation-policy.ts";
import {
  DigestSchema,
  NonEmptyIdSchema,
  type ApprovalId,
  type ApprovalRequestId,
  type ApprovalRevocationId,
  type ApprovalUseId,
  type ArtifactId,
  type AttemptId,
  type ChangeId,
  type Digest,
  type EventId,
  type FindingId,
  type MissionId,
  type MissionRevisionId,
  type OperationId,
  type PolicyId,
  type ProcessIncarnationId,
  type PropertyId,
  type RequirementId,
  type SnapshotId,
  type SpecId,
  type TaskId,
  type VerificationId,
  type WorkerId,
} from "./ids.ts";

export const MISSION_STATUSES = [
  "created",
  "running",
  "waiting",
  "paused",
  "completed",
  "blocked",
  "failed",
  "cancelled",
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

export const TERMINAL_MISSION_STATUSES: ReadonlySet<MissionStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export const TASK_STATUSES = [
  "planned",
  "ready",
  "running",
  "retryable",
  "committed",
  "blocked",
  "rejected",
  "abandoned",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "committed",
  "rejected",
  "abandoned",
]);

export const ATTEMPT_STATUSES = [
  "running",
  "output_verified",
  "committed",
  "interrupted",
  "failed",
  "uncertain",
  "rejected",
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const ARTIFACT_STATUSES = ["staged", "durable", "rejected"] as const;
export type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number];

export const OPERATION_STATUSES = [
  "requested",
  "completed",
  "reconciled",
  "unknown",
  "failed",
] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];

export const VERIFICATION_STATUSES = [
  "pass",
  "fail",
  "inconclusive",
  "not_run",
  "invalid",
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const PROPERTY_STATUSES = [
  "open",
  "supported",
  "violated",
  "inconclusive",
  "not_applicable",
  "waived",
] as const;
export type PropertyStatus = (typeof PROPERTY_STATUSES)[number];

export const PROPERTY_KINDS = [
  "safety",
  "liveness",
  "state_constraint",
  "executable_obligation",
] as const;
export type PropertyKind = (typeof PROPERTY_KINDS)[number];

export const CHANGE_STATUSES = [
  "proposed",
  "authorized",
  "executing",
  "validating",
  "review_ready",
  "rejected",
  "abandoned",
] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export const WORKER_STATUSES = ["available", "busy", "lost", "disabled"] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

export const DECISION_VALUES = ["approved", "rejected", "deferred"] as const;
export type DecisionValue = (typeof DECISION_VALUES)[number];

export const ACTOR_ROLES = [
  "human",
  "coordinator",
  "agent",
  "runtime",
  "worker",
  "external",
] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export const FINDING_OUTCOMES = [
  "model_violation",
  "specification_defect",
  "excluded_by_assumption",
  "implementation_defect",
  "duplicate",
  "unresolved",
] as const;
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];

export const FINDING_STATUSES = ["candidate", "confirmed", "rejected"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export interface Actor {
  readonly actorId: string;
  readonly role: ActorRole;
}

export interface SourceSnapshot {
  readonly snapshotId: SnapshotId;
  readonly repository: string;
  readonly commit: string;
  readonly treeDigest: Digest;
  readonly dependencyDigest: Digest;
  readonly buildConfigDigest: Digest;
  readonly submoduleDigests: Readonly<Record<string, Digest>>;
  readonly workingTreeDigest: Digest | null;
}

export interface TaskBudget {
  readonly maxDurationMs: number;
  readonly maxTokens: number;
  readonly maxRetries: number;
  readonly maxArtifacts: number;
  readonly maxDelegations: number;
}

export interface RunPolicy {
  readonly policyId: PolicyId;
  readonly missionDeadlineMs: number;
  readonly taskTimeoutMs: number;
  readonly retryLimit: number;
  readonly workerLimit: number;
  readonly tokenBudget: number;
  readonly checkerCpuLimit: number;
  readonly checkerMemoryMb: number;
  readonly checkerTimeoutMs: number;
  readonly artifactLimit: number;
  readonly maxArtifactBytes: number;
  readonly allowedMediaTypes: readonly string[];
  readonly delegationLimit: number;
  readonly writeScope: readonly string[];
  readonly networkScope: readonly string[];
  readonly maxEvidenceGapSeconds: number;
  readonly allowDynamicPlanning: boolean;
  readonly evidenceRuleSet: string;
  readonly remediation: RemediationEnvelope | null;
}

export interface MissionRevision {
  readonly revisionId: MissionRevisionId;
  readonly missionId: MissionId;
  readonly parentRevisionId: MissionRevisionId | null;
  readonly objective: string;
  readonly targetRule: string;
  readonly requiredTaskIds: readonly TaskId[];
  readonly requiredPropertyIds: readonly PropertyId[];
  readonly policyId: PolicyId;
  readonly crewConfigDigest: Digest;
  readonly createdBy: Actor;
  readonly approvalId: ApprovalId | null;
  readonly priorEvidenceNote: string | null;
  readonly createdAtUtc: string;
}

export interface TaskLease {
  readonly workerId: WorkerId;
  readonly fence: number;
  readonly expiresAtMonotonicMs: number;
  readonly incarnationId: ProcessIncarnationId;
}

export interface TaskDefinition {
  readonly taskId: TaskId;
  readonly taskKey: Digest;
  readonly createdInRevision: MissionRevisionId;
  readonly kind: string;
  readonly snapshotId: SnapshotId;
  readonly inputs: readonly TaskInputRef[];
  readonly specRevision: SpecId | null;
  readonly dependencies: readonly TaskId[];
  readonly role: string;
  readonly acceptanceRule: string;
  readonly contractVersion: string;
  readonly budget: TaskBudget;
  readonly writeScope: readonly string[];
}

export interface TaskRecord extends TaskDefinition {
  readonly status: TaskStatus;
  readonly fenceCounter: number;
  readonly activeLease: TaskLease | null;
  readonly committedArtifactId: ArtifactId | null;
  readonly blockReason: string | null;
}

export interface AttemptRecord {
  readonly attemptId: AttemptId;
  readonly taskId: TaskId;
  readonly createdInRevision: MissionRevisionId;
  readonly workerId: WorkerId;
  readonly attemptNumber: number;
  readonly fence: number;
  readonly startedAtMonotonicMs: number;
  readonly endedAtMonotonicMs: number | null;
  readonly status: AttemptStatus;
  readonly inputDigest: Digest;
  readonly outputArtifactId: ArtifactId | null;
  readonly failureReason: string | null;
  readonly externalOperationIds: readonly OperationId[];
}

export interface ArtifactRecord {
  readonly artifactId: ArtifactId;
  readonly createdInRevision: MissionRevisionId;
  readonly digest: Digest;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly producerAttemptId: AttemptId | null;
  readonly taskId: TaskId | null;
  readonly snapshotId: SnapshotId;
  readonly specRevision: SpecId | null;
  readonly createdAtUtc: string;
  readonly status: ArtifactStatus;
}

export interface PropertyRecord {
  readonly propertyId: PropertyId;
  readonly createdInRevision: MissionRevisionId;
  readonly requirementRefs: readonly RequirementId[];
  readonly expression: string;
  readonly kind: PropertyKind;
  readonly assumptions: readonly string[];
  readonly scope: string;
  readonly sourceRefs: readonly string[];
  readonly status: PropertyStatus;
  readonly waiverApprovalId: ApprovalId | null;
}

export interface SpecificationRecord {
  readonly specId: SpecId;
  readonly createdInRevision: MissionRevisionId;
  readonly snapshotId: SnapshotId;
  readonly artifactId: ArtifactId;
  readonly requirementIds: readonly RequirementId[];
  readonly propertyIds: readonly PropertyId[];
  readonly assumptions: readonly string[];
  readonly abstractionNote: string;
  readonly parentRevision: SpecId | null;
  readonly superseded: boolean;
}

export interface VerificationRecord {
  readonly verificationId: VerificationId;
  readonly createdInRevision: MissionRevisionId;
  readonly propertyId: PropertyId;
  readonly snapshotId: SnapshotId;
  readonly specId: SpecId;
  readonly checker: string;
  readonly toolVersion: string;
  readonly configDigest: Digest;
  readonly inputDigests: readonly Digest[];
  readonly status: VerificationStatus;
  readonly completedCleanly: boolean;
  readonly outputValid: boolean;
  readonly inputsMatched: boolean;
  readonly rawOutputArtifactId: ArtifactId;
  readonly counterexampleArtifactId: ArtifactId | null;
  readonly startedAtUtc: string;
  readonly endedAtUtc: string;
}

export interface FindingRecord {
  readonly findingId: FindingId;
  readonly createdInRevision: MissionRevisionId;
  readonly propertyId: PropertyId | null;
  readonly snapshotId: SnapshotId;
  readonly evidenceArtifactIds: readonly ArtifactId[];
  readonly summary: string;
  readonly status: FindingStatus;
  readonly basis: string;
  readonly reproductionArtifactId: ArtifactId | null;
  readonly outcome: FindingOutcome;
}

export type ChangeAuthorization =
  | {
      readonly basis: "policy_envelope";
      readonly policyId: PolicyId;
      readonly envelopeDigest: Digest;
    }
  | {
      readonly basis: "human_approval";
      readonly policyId: PolicyId;
      readonly approvalId: ApprovalId;
    };

export const CHANGED_PATH_KINDS = ["added", "modified", "deleted"] as const;
export type ChangedPathKind = (typeof CHANGED_PATH_KINDS)[number];

export interface ChangedPath {
  readonly path: string;
  readonly kind: ChangedPathKind;
}

export interface CandidateCommit {
  readonly commit: string;
  readonly baseCommit: string;
  readonly changedPaths: readonly ChangedPath[];
  readonly diffDigest: Digest;
  readonly diffArtifactId: ArtifactId;
}

export const CHECK_OUTCOMES = ["pass", "fail", "unknown"] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

export interface ChangeCheckResult {
  readonly kind: ChangeCheckKind;
  readonly candidateCommit: string;
  readonly outcome: CheckOutcome;
  readonly evidenceArtifactIds: readonly ArtifactId[];
  readonly summary: string;
  readonly recordedAtUtc: string;
}

export interface ChangeRecord {
  readonly changeId: ChangeId;
  readonly createdInRevision: MissionRevisionId;
  readonly findingId: FindingId;
  readonly snapshotId: SnapshotId;
  readonly permittedPaths: readonly string[];
  readonly intendedEffect: string;
  readonly acceptanceCriteria: string;
  readonly requiredChecks: readonly ChangeCheckKind[];
  readonly remediationClass: RemediationClass;
  readonly declaredRisk: DeclaredRisk;
  readonly proposedBy: Actor;
  readonly scopeDigest: Digest;
  readonly status: ChangeStatus;
  readonly authorization: ChangeAuthorization | null;
  readonly candidate: CandidateCommit | null;
  readonly checkResults: readonly ChangeCheckResult[];
  readonly closingReason: string | null;
}

export interface ExternalOperationRecord {
  readonly operationId: OperationId;
  readonly operationKey: Digest;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly kind: string;
  readonly externalSystem: string;
  readonly requestDigest: Digest;
  readonly idempotencyKey: string;
  readonly requestArgs: CanonicalValue | null;
  readonly status: OperationStatus;
  readonly receiptDigest: Digest | null;
  readonly note: string | null;
}

export interface ApprovalScope {
  readonly actionKind: string;
  readonly scopeDigest: Digest;
  readonly scopeDocument: CanonicalValue;
  readonly targetRefs: readonly string[];
}

export interface ApprovalRequest {
  readonly requestId: ApprovalRequestId;
  readonly missionId: MissionId;
  readonly revisionId: MissionRevisionId;
  readonly requestedBy: Actor;
  readonly actionKind: string;
  readonly scopeDigest: Digest;
  readonly scopeDocument: CanonicalValue;
  readonly targetRefs: readonly string[];
  readonly rationale: string;
  readonly blocking: boolean;
  readonly singleUse: boolean;
  readonly createdAtUtc: string;
  readonly expiresAtUtc: string | null;
}

export interface ApprovalRecord {
  readonly approvalId: ApprovalId;
  readonly requestId: ApprovalRequestId;
  readonly missionId: MissionId;
  readonly revisionId: MissionRevisionId;
  readonly requestedBy: Actor;
  readonly approverId: string;
  readonly decision: DecisionValue;
  readonly actionKind: string;
  readonly scopeDigest: Digest;
  readonly targetRefs: readonly string[];
  readonly policyId: PolicyId;
  readonly requestedAtUtc: string;
  readonly decidedAtUtc: string;
  readonly expiresAtUtc: string | null;
}

export interface ApprovalConsumption {
  readonly useId: ApprovalUseId;
  readonly approvalId: ApprovalId;
  readonly eventId: EventId;
  readonly actionDigest: Digest;
  readonly consumedAtUtc: string;
}

export interface ApprovalRevocation {
  readonly revocationId: ApprovalRevocationId;
  readonly approvalId: ApprovalId;
  readonly actorId: string;
  readonly reason: string;
  readonly revokedAtUtc: string;
}

export interface WaitDependency {
  readonly dependencyId: string;
  readonly source: string;
  readonly reason: string;
  readonly retryRule: string;
  readonly nextCheckMonotonicMs: number;
  readonly observedAtUtc: string;
}

export interface WorkerRecord {
  readonly workerId: WorkerId;
  readonly status: WorkerStatus;
  readonly activeAttemptId: AttemptId | null;
}

export interface MissionEvent {
  readonly eventId: EventId;
  readonly sequence: number;
  readonly missionId: MissionId;
  readonly revisionId: MissionRevisionId;
  readonly taskId: TaskId | null;
  readonly attemptId: AttemptId | null;
  readonly externalOperationId: OperationId | null;
  readonly actorId: string;
  readonly actorRole: ActorRole;
  readonly kind: string;
  readonly wallClockUtc: string;
  readonly monotonicMs: number;
  readonly clockSource: string;
  readonly incarnationId: ProcessIncarnationId;
  readonly causationId: EventId | null;
  readonly approvalId: ApprovalId | null;
  readonly inputArtifactIds: readonly ArtifactId[];
  readonly outputArtifactIds: readonly ArtifactId[];
  readonly previousStatus: string | null;
  readonly nextStatus: string | null;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface PredecessorReference {
  readonly predecessorMissionId: MissionId;
  readonly importedArtifactIds: readonly ArtifactId[];
  readonly basis: string;
}

export interface BudgetUsage {
  readonly tokensUsed: number;
  readonly artifactsCreated: number;
  readonly delegationsCreated: number;
}

export interface RunSession {
  readonly active: boolean;
  readonly incarnationId: ProcessIncarnationId;
  readonly clockSource: string;
  readonly lastMonotonicMs: number;
  readonly continuousActiveMs: number;
  readonly totalElapsedMs: number;
  readonly deadlineMonotonicMs: number | null;
}

export interface Mission {
  readonly missionId: MissionId;
  readonly status: MissionStatus;
  readonly predecessor: PredecessorReference | null;
  readonly currentRevisionId: MissionRevisionId;
  readonly revisions: Readonly<Record<string, MissionRevision>>;
  readonly policies: Readonly<Record<string, RunPolicy>>;
  readonly snapshots: Readonly<Record<string, SourceSnapshot>>;
  readonly tasks: Readonly<Record<string, TaskRecord>>;
  readonly attempts: Readonly<Record<string, AttemptRecord>>;
  readonly workers: Readonly<Record<string, WorkerRecord>>;
  readonly artifacts: Readonly<Record<string, ArtifactRecord>>;
  readonly specifications: Readonly<Record<string, SpecificationRecord>>;
  readonly properties: Readonly<Record<string, PropertyRecord>>;
  readonly approvalRequests: Readonly<Record<string, ApprovalRequest>>;
  readonly approvals: Readonly<Record<string, ApprovalRecord>>;
  readonly approvalConsumptions: readonly ApprovalConsumption[];
  readonly approvalRevocations: readonly ApprovalRevocation[];
  readonly verifications: Readonly<Record<string, VerificationRecord>>;
  readonly findings: Readonly<Record<string, FindingRecord>>;
  readonly changes: Readonly<Record<string, ChangeRecord>>;
  readonly externalOperations: Readonly<Record<string, ExternalOperationRecord>>;
  readonly events: readonly MissionEvent[];
  readonly session: RunSession;
  readonly waitingOn: WaitDependency | null;
  readonly blockReason: string | null;
  readonly needsHumanDecision: boolean;
  readonly finalReportArtifactId: ArtifactId | null;
  readonly budgetUsage: BudgetUsage;
}

export const MissionStatusSchema = z.enum(MISSION_STATUSES);
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export const AttemptStatusSchema = z.enum(ATTEMPT_STATUSES);
export const ArtifactStatusSchema = z.enum(ARTIFACT_STATUSES);
export const OperationStatusSchema = z.enum(OPERATION_STATUSES);
export const VerificationStatusSchema = z.enum(VERIFICATION_STATUSES);
export const PropertyStatusSchema = z.enum(PROPERTY_STATUSES);
export const ChangeStatusSchema = z.enum(CHANGE_STATUSES);
export const WorkerStatusSchema = z.enum(WORKER_STATUSES);
export const DecisionValueSchema = z.enum(DECISION_VALUES);
export const ActorRoleSchema = z.enum(ACTOR_ROLES);
export const FindingOutcomeSchema = z.enum(FINDING_OUTCOMES);

export const ActorSchema = z.object({
  actorId: NonEmptyIdSchema,
  role: ActorRoleSchema,
});

export const TaskBudgetSchema = z.object({
  maxDurationMs: z.number().int().positive(),
  maxTokens: z.number().int().nonnegative(),
  maxRetries: z.number().int().nonnegative(),
  maxArtifacts: z.number().int().nonnegative(),
  maxDelegations: z.number().int().nonnegative(),
});

export const SourceSnapshotSchema = z.object({
  snapshotId: NonEmptyIdSchema,
  repository: z.string().min(1),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  treeDigest: DigestSchema,
  dependencyDigest: DigestSchema,
  buildConfigDigest: DigestSchema,
  submoduleDigests: z.record(z.string(), DigestSchema),
  workingTreeDigest: DigestSchema.nullable(),
});
