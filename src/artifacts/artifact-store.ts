import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  Err,
  MakeError,
  Ok,
  ParseDigest,
  SHA256Hex,
  type Digest,
  type Result,
} from "../state/index.ts";

export interface ArtifactPublishPolicy {
  readonly maxArtifactBytes: number;
  readonly allowedMediaTypes: readonly string[];
}

export interface PublishedArtifactBytes {
  readonly digest: Digest;
  readonly sizeBytes: number;
  readonly objectPath: string;
}

const PREFIX_LENGTH = 2;

function SyncDirectory(dirPath: string): void {
  const dirFd = openSync(dirPath, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function AssertContainedPath(rootDir: string, candidatePath: string): Result<string> {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel.startsWith("..") || rel === "" || rel.includes("\0")) {
    return Err(
      MakeError("authorization_violation", "PATH_TRAVERSAL_REJECTED", "Artifact path escapes root directory", {
        candidatePath,
      }),
    );
  }
  return Ok(resolvedCandidate);
}

function AssertNotSymlink(filePath: string): Result<void> {
  if (!existsSync(filePath)) {
    return Ok(undefined);
  }
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    return Err(
      MakeError("integrity_failure", "SYMLINK_REJECTED", "Artifact store forbids symbolic links", {
        filePath,
      }),
    );
  }
  return Ok(undefined);
}

export class ArtifactStore {
  readonly rootDir: string;
  private readonly stagingDir: string;
  private readonly objectsDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    this.stagingDir = join(this.rootDir, "staging");
    this.objectsDir = join(this.rootDir, "objects");
    mkdirSync(this.stagingDir, { recursive: true });
    mkdirSync(this.objectsDir, { recursive: true });
  }

  private ObjectPathFor(digest: Digest): Result<string> {
    const parsed = ParseDigest(digest);
    if (!parsed.ok) {
      return parsed;
    }
    const prefix = parsed.value.slice(0, PREFIX_LENGTH);
    const candidate = join(this.objectsDir, prefix, parsed.value);
    return AssertContainedPath(this.objectsDir, candidate);
  }

  Publish(
    bytes: Uint8Array,
    mediaType: string,
    policy: ArtifactPublishPolicy,
  ): Result<PublishedArtifactBytes> {
    if (bytes.byteLength > policy.maxArtifactBytes) {
      return Err(
        MakeError("resource_limit", "ARTIFACT_SIZE_EXCEEDED", "Artifact exceeds policy maxArtifactBytes", {
          sizeBytes: bytes.byteLength,
          maxArtifactBytes: policy.maxArtifactBytes,
        }),
      );
    }
    if (!policy.allowedMediaTypes.includes(mediaType)) {
      return Err(
        MakeError("invalid_input", "MEDIA_TYPE_DISALLOWED", `Media type ${mediaType} is not allowed`, {
          mediaType,
        }),
      );
    }

    const digest = SHA256Hex(bytes);
    const objectPathResult = this.ObjectPathFor(digest);
    if (!objectPathResult.ok) {
      return objectPathResult;
    }
    const objectPath = objectPathResult.value;
    const prefixDir = join(this.objectsDir, digest.slice(0, PREFIX_LENGTH));
    mkdirSync(prefixDir, { recursive: true });

    const stagedPath = join(this.stagingDir, `${digest}-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(stagedPath, "wx", 0o600);
      let written = 0;
      while (written < bytes.byteLength) {
        const chunk = writeSync(fd, bytes, written, bytes.byteLength - written);
        written += chunk;
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;

      const symlinkCheck = AssertNotSymlink(objectPath);
      if (!symlinkCheck.ok) {
        return symlinkCheck;
      }

      try {
        linkSync(stagedPath, objectPath);
        SyncDirectory(prefixDir);
      } catch (error: unknown) {
        const code = (error as { code?: string }).code;
        if (code !== "EEXIST") {
          return Err(
            MakeError("persistence_failure", "ARTIFACT_PUBLISH_FAILED", "Failed to publish artifact bytes", {
              code: code ?? "unknown",
            }),
          );
        }
      } finally {
        if (existsSync(stagedPath)) {
          unlinkSync(stagedPath);
        }
      }
    } catch (error: unknown) {
      if (fd !== undefined) {
        closeSync(fd);
      }
      if (existsSync(stagedPath)) {
        unlinkSync(stagedPath);
      }
      return Err(
        MakeError("persistence_failure", "ARTIFACT_STAGE_FAILED", "Failed to stage artifact bytes", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }

    const readBack = this.Read(digest);
    if (!readBack.ok) {
      return readBack;
    }
    if (readBack.value.byteLength !== bytes.byteLength) {
      return Err(
        MakeError("integrity_failure", "ARTIFACT_SIZE_MISMATCH", "Published artifact size does not match input"),
      );
    }

    return Ok({
      digest,
      sizeBytes: bytes.byteLength,
      objectPath,
    });
  }

  Read(digest: Digest): Result<Uint8Array> {
    const objectPathResult = this.ObjectPathFor(digest);
    if (!objectPathResult.ok) {
      return objectPathResult;
    }
    const objectPath = objectPathResult.value;
    const symlinkCheck = AssertNotSymlink(objectPath);
    if (!symlinkCheck.ok) {
      return symlinkCheck;
    }
    if (!existsSync(objectPath)) {
      return Err(
        MakeError("integrity_failure", "ARTIFACT_MISSING", `Artifact bytes missing for digest ${digest}`, {
          digest,
        }),
      );
    }
    const bytes = new Uint8Array(readFileSync(objectPath));
    const recomputed = SHA256Hex(bytes);
    if (recomputed !== digest) {
      return Err(
        MakeError("integrity_failure", "ARTIFACT_DIGEST_CORRUPT", "Stored artifact bytes failed SHA-256 verification", {
          expected: digest,
          actual: recomputed,
        }),
      );
    }
    return Ok(bytes);
  }

  Verify(digest: Digest): Result<boolean> {
    const readResult = this.Read(digest);
    if (!readResult.ok) {
      return readResult;
    }
    return Ok(true);
  }

  FindOrphans(referencedDigests: ReadonlySet<string>): Result<readonly Digest[]> {
    const orphans: Digest[] = [];
    const prefixes = readdirSync(this.objectsDir).sort((left, right) => left.localeCompare(right));
    for (const prefix of prefixes) {
      const prefixDir = join(this.objectsDir, prefix);
      const stat = lstatSync(prefixDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        continue;
      }
      const entries = readdirSync(prefixDir).sort((left, right) => left.localeCompare(right));
      for (const entry of entries) {
        const parsed = ParseDigest(entry);
        if (!parsed.ok) {
          continue;
        }
        if (!referencedDigests.has(parsed.value)) {
          orphans.push(parsed.value);
        }
      }
    }
    return Ok(orphans);
  }
}
