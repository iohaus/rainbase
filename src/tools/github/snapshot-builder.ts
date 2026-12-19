import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AsSnapshotId,
  Err,
  MakeError,
  Ok,
  SHA256Hex,
  type Digest,
  type Result,
  type SnapshotId,
  type SourceSnapshot,
} from "../../state/index.ts";
import { BuildGitEnvironment, FindGitExecutable } from "../git/index.ts";

const FULL_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const DEPENDENCY_FILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;
const BUILD_CONFIG_FILES = ["package.json", "tsconfig.json", "tsconfig.build.json"] as const;

export interface BuildSnapshotOptions {
  readonly repoDir: string;
  readonly repository: string;
  readonly commitSha: string;
  readonly snapshotId?: SnapshotId;
  readonly includeWorkingTree?: boolean;
}

function RunGit(repoDir: string, args: readonly string[]): Result<string> {
  const gitExecutable = FindGitExecutable();
  if (!gitExecutable.ok) {
    return gitExecutable;
  }
  try {
    const output = execFileSync(gitExecutable.value, args, {
      cwd: repoDir,
      env: BuildGitEnvironment(),
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return Ok(output);
  } catch (error: unknown) {
    return Err(
      MakeError("persistence_failure", "GIT_COMMAND_FAILED", `Git command failed: git ${args[0] ?? ""}`, {
        reason: error instanceof Error ? error.message : "unknown",
      }),
    );
  }
}

function ReadGitBlobAtCommit(repoDir: string, commitSha: string, filePath: string): string | null {
  const result = RunGit(repoDir, ["show", `${commitSha}:${filePath}`]);
  return result.ok ? result.value : null;
}

function DigestCommitFiles(repoDir: string, commitSha: string, fileNames: readonly string[]): Digest {
  const parts: string[] = [];
  const sortedNames = [...fileNames].sort((left, right) => left.localeCompare(right));
  for (const fileName of sortedNames) {
    const content = ReadGitBlobAtCommit(repoDir, commitSha, fileName);
    if (content !== null) {
      parts.push(`${fileName}:${SHA256Hex(content)}`);
    }
  }
  return SHA256Hex(parts.join("\n"));
}

function ParseSubmodulesFromTree(treeListing: string): Readonly<Record<string, Digest>> {
  const submodules: Record<string, Digest> = {};
  const lines = treeListing.split("\n").filter((line) => line.length > 0);
  for (const line of lines) {
    const [meta, path] = line.split("\t");
    if (meta === undefined || path === undefined) {
      continue;
    }
    const [mode, objectType, objectHash] = meta.split(" ");
    if (mode === "160000" && objectType === "commit" && objectHash !== undefined) {
      submodules[path] = SHA256Hex(objectHash);
    }
  }
  return submodules;
}

export function BuildSourceSnapshot(options: BuildSnapshotOptions): Result<SourceSnapshot> {
  if (!FULL_COMMIT_SHA_PATTERN.test(options.commitSha)) {
    return Err(
      MakeError(
        "invalid_input",
        "MUTABLE_OR_INVALID_COMMIT_REF",
        "Snapshot requires an exact 40-character lowercase hexadecimal commit SHA",
        { commitSha: options.commitSha },
      ),
    );
  }

  const repoDir = resolve(options.repoDir);
  const typeCheck = RunGit(repoDir, ["cat-file", "-t", options.commitSha]);
  if (!typeCheck.ok || typeCheck.value.trim() !== "commit") {
    return Err(
      MakeError("invalid_input", "COMMIT_NOT_FOUND", `Commit ${options.commitSha} does not exist in repository`, {
        commitSha: options.commitSha,
      }),
    );
  }

  const treeResult = RunGit(repoDir, ["ls-tree", "-r", "--full-tree", options.commitSha]);
  if (!treeResult.ok) {
    return treeResult;
  }
  const treeDigest = SHA256Hex(treeResult.value);
  const dependencyDigest = DigestCommitFiles(repoDir, options.commitSha, DEPENDENCY_FILES);
  const buildConfigDigest = DigestCommitFiles(repoDir, options.commitSha, BUILD_CONFIG_FILES);
  const submoduleDigests = ParseSubmodulesFromTree(treeResult.value);

  const statusResult = RunGit(repoDir, ["status", "--porcelain"]);
  if (!statusResult.ok) {
    return statusResult;
  }
  const dirtyLines = statusResult.value
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .sort((left, right) => left.localeCompare(right));

  let workingTreeDigest: Digest | null = null;
  if (dirtyLines.length > 0) {
    if (options.includeWorkingTree !== true) {
      return Err(
        MakeError(
          "domain_outcome",
          "DIRTY_WORKING_TREE",
          "Working tree has uncommitted changes; clean the repository or set includeWorkingTree",
          { dirtyFileCount: dirtyLines.length },
        ),
      );
    }
    const dirtyParts: string[] = [];
    for (const line of dirtyLines) {
      const filePath = line.slice(3).trim();
      const absPath = join(repoDir, filePath);
      const fileDigest = existsSync(absPath) ? SHA256Hex(readFileSync(absPath)) : SHA256Hex("deleted");
      dirtyParts.push(`${line}:${fileDigest}`);
    }
    workingTreeDigest = SHA256Hex(dirtyParts.join("\n"));
  }

  const snapshotId =
    options.snapshotId ??
    AsSnapshotId(`snap-${options.commitSha.slice(0, 12)}-${treeDigest.slice(0, 8)}`);

  return Ok({
    snapshotId,
    repository: options.repository,
    commit: options.commitSha,
    treeDigest,
    dependencyDigest,
    buildConfigDigest,
    submoduleDigests,
    workingTreeDigest,
  });
}
