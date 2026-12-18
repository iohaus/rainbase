import { createHash } from "node:crypto";
import { AsDigest, type ArtifactId, type Digest, type MissionId, type SnapshotId, type SpecId } from "./ids.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";

export type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue };

export interface TaskInputRef {
  readonly artifactId: ArtifactId;
  readonly digest: Digest;
}

const MAX_CANONICAL_DEPTH = 64;

function SerializeCanonical(value: CanonicalValue, depth: number): Result<string> {
  if (depth > MAX_CANONICAL_DEPTH) {
    return Err(
      MakeError("resource_limit", "CANONICAL_DEPTH_EXCEEDED", "Canonical serialization depth limit exceeded", {
        maxDepth: MAX_CANONICAL_DEPTH,
      }),
    );
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return Ok(JSON.stringify(value));
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return Err(
        MakeError("invalid_input", "NON_FINITE_NUMBER", "Canonical serialization forbids non-finite numbers"),
      );
    }
    const normalized = Object.is(value, -0) ? 0 : value;
    return Ok(JSON.stringify(normalized));
  }
  if (Array.isArray(value)) {
    const encodedItems: string[] = [];
    for (const item of value as readonly CanonicalValue[]) {
      const encoded = SerializeCanonical(item, depth + 1);
      if (!encoded.ok) {
        return encoded;
      }
      encodedItems.push(encoded.value);
    }
    return Ok(`[${encodedItems.join(",")}]`);
  }
  const record = value as Readonly<Record<string, CanonicalValue>>;
  const sortedKeys = Object.keys(record).sort((left, right) => left.localeCompare(right));
  const encodedEntries: string[] = [];
  for (const key of sortedKeys) {
    const entryValue = record[key];
    if (entryValue === undefined) {
      continue;
    }
    const encoded = SerializeCanonical(entryValue, depth + 1);
    if (!encoded.ok) {
      return encoded;
    }
    encodedEntries.push(`${JSON.stringify(key)}:${encoded.value}`);
  }
  return Ok(`{${encodedEntries.join(",")}}`);
}

export function Canonicalize(value: CanonicalValue): Result<string> {
  return SerializeCanonical(value, 0);
}

export function SHA256Hex(content: string | Uint8Array): Digest {
  return AsDigest(createHash("sha256").update(content).digest("hex"));
}

export function ComputeScopeDigest(scope: CanonicalValue): Result<Digest> {
  const serialized = Canonicalize(scope);
  if (!serialized.ok) {
    return serialized;
  }
  return Ok(SHA256Hex(serialized.value));
}

export interface TaskKeyInput {
  readonly missionId: MissionId;
  readonly kind: string;
  readonly snapshotId: SnapshotId;
  readonly inputs: readonly TaskInputRef[];
  readonly specRevision: SpecId | null;
  readonly contractVersion: string;
}

export function ComputeTaskKey(input: TaskKeyInput): Result<Digest> {
  const sortedInputs = [...input.inputs].sort((left, right) => {
    const byId = left.artifactId.localeCompare(right.artifactId);
    if (byId !== 0) {
      return byId;
    }
    return left.digest.localeCompare(right.digest);
  });
  const canonicalPayload: CanonicalValue = {
    contractVersion: input.contractVersion,
    inputs: sortedInputs.map((item) => ({
      artifactId: item.artifactId,
      digest: item.digest,
    })),
    kind: input.kind,
    missionId: input.missionId,
    snapshotId: input.snapshotId,
    specRevision: input.specRevision,
  };
  return ComputeScopeDigest(canonicalPayload);
}

export interface OperationKeyInput {
  readonly missionId: MissionId;
  readonly taskId: string;
  readonly taskKey: Digest;
  readonly operationKind: string;
  readonly canonicalRequest: CanonicalValue;
}

export function ComputeOperationKey(input: OperationKeyInput): Result<Digest> {
  const canonicalPayload: CanonicalValue = {
    canonicalRequest: input.canonicalRequest,
    missionId: input.missionId,
    operationKind: input.operationKind,
    taskId: input.taskId,
    taskKey: input.taskKey,
  };
  return ComputeScopeDigest(canonicalPayload);
}
