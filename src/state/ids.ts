import { z } from "zod";
import { Err, MakeError, Ok, type Result } from "./result.ts";

declare const BRAND_SYMBOL: unique symbol;

export type BrandedId<Tag extends string> = string & { readonly [BRAND_SYMBOL]: Tag };

export type MissionId = BrandedId<"MissionId">;
export type TaskId = BrandedId<"TaskId">;
export type AttemptId = BrandedId<"AttemptId">;
export type WorkerId = BrandedId<"WorkerId">;
export type SnapshotId = BrandedId<"SnapshotId">;
export type SpecId = BrandedId<"SpecId">;
export type RequirementId = BrandedId<"RequirementId">;
export type PropertyId = BrandedId<"PropertyId">;
export type ArtifactId = BrandedId<"ArtifactId">;
export type VerificationId = BrandedId<"VerificationId">;
export type FindingId = BrandedId<"FindingId">;
export type ChangeId = BrandedId<"ChangeId">;
export type OperationId = BrandedId<"OperationId">;
export type EventId = BrandedId<"EventId">;
export type ApprovalRequestId = BrandedId<"ApprovalRequestId">;
export type ApprovalId = BrandedId<"ApprovalId">;
export type ApprovalUseId = BrandedId<"ApprovalUseId">;
export type ApprovalRevocationId = BrandedId<"ApprovalRevocationId">;
export type MissionRevisionId = BrandedId<"MissionRevisionId">;
export type QualificationId = BrandedId<"QualificationId">;
export type IntervalId = BrandedId<"IntervalId">;
export type ProcessIncarnationId = BrandedId<"ProcessIncarnationId">;
export type PolicyId = BrandedId<"PolicyId">;
export type Digest = BrandedId<"Digest">;

const MAX_ID_LENGTH = 256;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export const NonEmptyIdSchema = z
  .string()
  .min(1)
  .max(MAX_ID_LENGTH)
  .regex(ID_PATTERN);

export const DigestSchema = z.string().regex(SHA256_HEX_PATTERN);

export function ParseBrandedId<Tag extends string>(
  raw: string,
  label: Tag,
): Result<BrandedId<Tag>> {
  const parsed = NonEmptyIdSchema.safeParse(raw);
  if (!parsed.success) {
    return Err(
      MakeError("invalid_input", "INVALID_IDENTIFIER", `Invalid ${label}`, {
        label,
        raw,
      }),
    );
  }
  return Ok(parsed.data as BrandedId<Tag>);
}

export function ParseDigest(raw: string): Result<Digest> {
  const parsed = DigestSchema.safeParse(raw);
  if (!parsed.success) {
    return Err(
      MakeError("invalid_input", "INVALID_DIGEST", "Digest must be 64 lowercase hexadecimal characters", {
        raw,
      }),
    );
  }
  return Ok(parsed.data as Digest);
}

export function AsMissionId(raw: string): MissionId {
  return raw as MissionId;
}

export function AsTaskId(raw: string): TaskId {
  return raw as TaskId;
}

export function AsAttemptId(raw: string): AttemptId {
  return raw as AttemptId;
}

export function AsWorkerId(raw: string): WorkerId {
  return raw as WorkerId;
}

export function AsSnapshotId(raw: string): SnapshotId {
  return raw as SnapshotId;
}

export function AsSpecId(raw: string): SpecId {
  return raw as SpecId;
}

export function AsRequirementId(raw: string): RequirementId {
  return raw as RequirementId;
}

export function AsPropertyId(raw: string): PropertyId {
  return raw as PropertyId;
}

export function AsArtifactId(raw: string): ArtifactId {
  return raw as ArtifactId;
}

export function AsVerificationId(raw: string): VerificationId {
  return raw as VerificationId;
}

export function AsFindingId(raw: string): FindingId {
  return raw as FindingId;
}

export function AsChangeId(raw: string): ChangeId {
  return raw as ChangeId;
}

export function AsOperationId(raw: string): OperationId {
  return raw as OperationId;
}

export function AsEventId(raw: string): EventId {
  return raw as EventId;
}

export function AsApprovalRequestId(raw: string): ApprovalRequestId {
  return raw as ApprovalRequestId;
}

export function AsApprovalId(raw: string): ApprovalId {
  return raw as ApprovalId;
}

export function AsApprovalUseId(raw: string): ApprovalUseId {
  return raw as ApprovalUseId;
}

export function AsApprovalRevocationId(raw: string): ApprovalRevocationId {
  return raw as ApprovalRevocationId;
}

export function AsMissionRevisionId(raw: string): MissionRevisionId {
  return raw as MissionRevisionId;
}

export function AsQualificationId(raw: string): QualificationId {
  return raw as QualificationId;
}

export function AsIntervalId(raw: string): IntervalId {
  return raw as IntervalId;
}

export function AsProcessIncarnationId(raw: string): ProcessIncarnationId {
  return raw as ProcessIncarnationId;
}

export function AsPolicyId(raw: string): PolicyId {
  return raw as PolicyId;
}

export function AsDigest(raw: string): Digest {
  return raw as Digest;
}
