import { z } from "zod";
import {
  ACTOR_ROLES,
  AsApprovalId,
  AsApprovalRequestId,
  AsApprovalRevocationId,
  AsArtifactId,
  AsDigest,
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsPropertyId,
  AsRequirementId,
  AsSnapshotId,
  AsSpecId,
  AsTaskId,
  AsWorkerId,
  DECISION_VALUES,
  DigestSchema,
  NonEmptyIdSchema,
  ParseRemediationEnvelope,
  PROPERTY_KINDS,
  PROPERTY_STATUSES,
  WORKER_STATUSES,
  type RemediationEnvelope,
} from "../state/index.ts";
import type { ControlRequest } from "./control-protocol.ts";

const MAX_TEXT_LENGTH = 8_192;
const MAX_LIST_LENGTH = 1_024;
const MAX_PAGE_SIZE = 1_000;

const Text = z.string().max(MAX_TEXT_LENGTH);
const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const List = <T extends z.ZodType>(item: T) => z.array(item).max(MAX_LIST_LENGTH);
const UtcTimestamp = z.iso.datetime();

const MissionIdSchema = NonEmptyIdSchema.transform(AsMissionId);
const TaskIdSchema = NonEmptyIdSchema.transform(AsTaskId);
const ArtifactIdSchema = NonEmptyIdSchema.transform(AsArtifactId);
const RevisionIdSchema = NonEmptyIdSchema.transform(AsMissionRevisionId);
const PolicyIdSchema = NonEmptyIdSchema.transform(AsPolicyId);
const SnapshotIdSchema = NonEmptyIdSchema.transform(AsSnapshotId);
const SpecIdSchema = NonEmptyIdSchema.transform(AsSpecId);
const PropertyIdSchema = NonEmptyIdSchema.transform(AsPropertyId);
const RequirementIdSchema = NonEmptyIdSchema.transform(AsRequirementId);
const ApprovalIdSchema = NonEmptyIdSchema.transform(AsApprovalId);
const Digest = DigestSchema.transform(AsDigest);

const ActorSchema = z.strictObject({ actorId: NonEmptyIdSchema, role: z.enum(ACTOR_ROLES) });

const RemediationSchema = z.unknown().transform((raw, context): RemediationEnvelope => {
  const parsed = ParseRemediationEnvelope(raw);
  if (!parsed.ok) {
    context.addIssue({ code: "custom", message: parsed.error.message });
    return z.NEVER;
  }
  return parsed.value;
});

const PolicySchema = z.strictObject({
  policyId: PolicyIdSchema,
  missionDeadlineMs: Positive,
  taskTimeoutMs: Positive,
  retryLimit: Count,
  workerLimit: Positive,
  tokenBudget: Count,
  checkerCpuLimit: Positive,
  checkerMemoryMb: Positive,
  checkerTimeoutMs: Positive,
  artifactLimit: Count,
  maxArtifactBytes: Positive,
  allowedMediaTypes: List(Text),
  delegationLimit: Count,
  writeScope: List(Text),
  networkScope: List(Text),
  maxEvidenceGapSeconds: Positive,
  allowDynamicPlanning: z.boolean(),
  evidenceRuleSet: Text,
  remediation: RemediationSchema.nullable(),
});

const RevisionSchema = z.strictObject({
  revisionId: RevisionIdSchema,
  missionId: MissionIdSchema,
  parentRevisionId: RevisionIdSchema.nullable(),
  objective: Text,
  targetRule: Text,
  requiredTaskIds: List(TaskIdSchema),
  requiredPropertyIds: List(PropertyIdSchema),
  policyId: PolicyIdSchema,
  crewConfigDigest: Digest,
  createdBy: ActorSchema,
  approvalId: ApprovalIdSchema.nullable(),
  priorEvidenceNote: Text.nullable(),
  createdAtUtc: UtcTimestamp,
});

const SnapshotSchema = z.strictObject({
  snapshotId: SnapshotIdSchema,
  repository: Text,
  commit: Text,
  treeDigest: Digest,
  dependencyDigest: Digest,
  buildConfigDigest: Digest,
  submoduleDigests: z.record(Text, Digest),
  workingTreeDigest: Digest.nullable(),
});

const TaskSchema = z.strictObject({
  taskId: TaskIdSchema,
  taskKey: Digest,
  createdInRevision: RevisionIdSchema,
  kind: Text,
  snapshotId: SnapshotIdSchema,
  inputs: List(z.strictObject({ artifactId: ArtifactIdSchema, digest: Digest })),
  specRevision: SpecIdSchema.nullable(),
  dependencies: List(TaskIdSchema),
  role: Text,
  acceptanceRule: Text,
  contractVersion: Text,
  budget: z.strictObject({ maxDurationMs: Positive, maxTokens: Count, maxRetries: Count, maxArtifacts: Count, maxDelegations: Count }),
  writeScope: List(Text),
});

const SpecificationSchema = z.strictObject({
  specId: SpecIdSchema,
  createdInRevision: RevisionIdSchema,
  snapshotId: SnapshotIdSchema,
  artifactId: ArtifactIdSchema,
  requirementIds: List(RequirementIdSchema),
  propertyIds: List(PropertyIdSchema),
  assumptions: List(Text),
  abstractionNote: Text,
  parentRevision: SpecIdSchema.nullable(),
  superseded: z.boolean(),
});

const PropertySchema = z.strictObject({
  propertyId: PropertyIdSchema,
  createdInRevision: RevisionIdSchema,
  requirementRefs: List(RequirementIdSchema),
  expression: Text,
  kind: z.enum(PROPERTY_KINDS),
  assumptions: List(Text),
  scope: Text,
  sourceRefs: List(Text),
  status: z.enum(PROPERTY_STATUSES),
  waiverApprovalId: ApprovalIdSchema.nullable(),
});

const WorkerSchema = z.strictObject({
  workerId: NonEmptyIdSchema.transform(AsWorkerId),
  status: z.enum(WORKER_STATUSES),
  activeAttemptId: z.null(),
});

const MissionDefinitionFields = {
  missionId: MissionIdSchema,
  initialRevision: RevisionSchema,
  policy: PolicySchema,
  initialSnapshot: SnapshotSchema,
  initialTasks: List(TaskSchema),
  initialSpecifications: List(SpecificationSchema),
  initialProperties: List(PropertySchema),
  initialWorkers: List(WorkerSchema),
};

const MissionRef = z.strictObject({ missionId: MissionIdSchema });
const Reasoned = z.strictObject({ missionId: MissionIdSchema, reason: Text.min(1) });
const Page = { limit: z.number().int().positive().max(MAX_PAGE_SIZE).optional(), offset: Count.optional() };

export const ControlRequestSchema: z.ZodType<ControlRequest> = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("mission.create"), payload: z.strictObject(MissionDefinitionFields) }),
  z.strictObject({ action: z.literal("mission.inspect"), payload: MissionRef }),
  z.strictObject({ action: z.literal("mission.list"), payload: z.strictObject(Page).optional() }),
  z.strictObject({ action: z.literal("mission.start"), payload: MissionRef }),
  z.strictObject({ action: z.literal("mission.pause"), payload: Reasoned }),
  z.strictObject({ action: z.literal("mission.resume"), payload: MissionRef }),
  z.strictObject({ action: z.literal("mission.cancel"), payload: Reasoned }),
  z.strictObject({ action: z.literal("mission.unblock"), payload: z.strictObject({ missionId: MissionIdSchema, resolutionBasis: Text.min(1) }) }),
  z.strictObject({
    action: z.literal("mission.propose_revision"),
    payload: z.strictObject({
      missionId: MissionIdSchema,
      proposal: z.strictObject({
        requestId: NonEmptyIdSchema.transform(AsApprovalRequestId),
        nextRevision: RevisionSchema,
        newPolicy: PolicySchema.optional(),
        rationale: Text.min(1),
        expiresAtUtc: UtcTimestamp.nullable(),
      }),
    }),
  }),
  z.strictObject({
    action: z.literal("mission.revise"),
    payload: z.strictObject({
      missionId: MissionIdSchema,
      revision: z.strictObject({ nextRevision: RevisionSchema, approvalId: ApprovalIdSchema, newPolicy: PolicySchema.optional() }),
    }),
  }),
  z.strictObject({
    action: z.literal("mission.successor"),
    payload: z.strictObject({ predecessorMissionId: MissionIdSchema, input: z.strictObject(MissionDefinitionFields), basis: Text.min(1) }),
  }),
  z.strictObject({ action: z.literal("task.list"), payload: MissionRef }),
  z.strictObject({ action: z.literal("task.inspect"), payload: z.strictObject({ missionId: MissionIdSchema, taskId: TaskIdSchema }) }),
  z.strictObject({ action: z.literal("approval.list"), payload: MissionRef }),
  z.strictObject({
    action: z.literal("approval.decide"),
    payload: z.strictObject({
      missionId: MissionIdSchema,
      approvalId: ApprovalIdSchema,
      requestId: NonEmptyIdSchema.transform(AsApprovalRequestId),
      decision: z.enum(DECISION_VALUES),
      expiresAtUtc: UtcTimestamp.nullable(),
    }),
  }),
  z.strictObject({
    action: z.literal("approval.revoke"),
    payload: z.strictObject({
      missionId: MissionIdSchema,
      revocationId: NonEmptyIdSchema.transform(AsApprovalRevocationId),
      approvalId: ApprovalIdSchema,
      reason: Text.min(1),
    }),
  }),
  z.strictObject({ action: z.literal("artifact.inspect"), payload: z.strictObject({ missionId: MissionIdSchema, artifactId: ArtifactIdSchema }) }),
  z.strictObject({ action: z.literal("artifact.verify"), payload: z.strictObject({ missionId: MissionIdSchema, artifactId: ArtifactIdSchema }) }),
  z.strictObject({ action: z.literal("events.list"), payload: z.strictObject({ missionId: MissionIdSchema, ...Page }) }),
  z.strictObject({ action: z.literal("session.status"), payload: MissionRef }),
  z.strictObject({ action: z.literal("report.export"), payload: MissionRef }),
]);
