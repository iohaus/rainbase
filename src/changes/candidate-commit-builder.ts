import { join } from "node:path";
import { CheckCandidateChangeSet, Err, MakeError, Ok, SHA256Hex, type ChangedPath, type ChangeRecord, type Digest, type Result } from "../state/index.ts";
import { CandidateBranchRef, RunGit, RunGitBytes } from "../tools/git/index.ts";
import { ComputeCandidateDiff, type CandidateDiffEntry, type DiffViolation } from "./candidate-diff.ts";
import { DEFAULT_TREE_LIMITS, ReadBaseTree, ResolveCommit, ScanCandidateTree, type TreeLimits } from "./candidate-tree.ts";
import type { CandidateWorkspace } from "./candidate-workspace.ts";

export interface CommitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface BuildCandidateCommitInput {
  readonly repoDir: string;
  readonly workspace: CandidateWorkspace;
  readonly change: ChangeRecord;
  readonly expectedBaseCommit: string;
  readonly identity: CommitIdentity;
  readonly limits?: TreeLimits;
}

export interface BuiltCandidate {
  readonly commit: string;
  readonly tree: string;
  readonly baseCommit: string;
  readonly branchRef: string;
  readonly changedPaths: readonly ChangedPath[];
  readonly patch: Buffer;
  readonly patchDigest: Digest;
}

export type CandidateBuildOutcome =
  | { readonly kind: "built"; readonly candidate: BuiltCandidate }
  | { readonly kind: "refused"; readonly violations: readonly DiffViolation[] };

const IDENTITY_FIELD_PATTERN = /^[^\n\r<>\0]{1,200}$/;
const EMAIL_PATTERN = /^[^\s<>@]{1,64}@[^\s<>@]{1,190}$/;
function Refuse(violations: readonly DiffViolation[]): Result<CandidateBuildOutcome> {
  return Ok({ kind: "refused", violations });
}

function ValidateIdentity(identity: CommitIdentity): Result<void> {
  if (!IDENTITY_FIELD_PATTERN.test(identity.name) || !EMAIL_PATTERN.test(identity.email)) {
    return Err(MakeError("invalid_input", "INVALID_COMMIT_IDENTITY", "Commit identity needs a plain name and an email address"));
  }
  return Ok(undefined);
}

async function WriteBlobs(repoDir: string, changes: readonly CandidateDiffEntry[]): Promise<Result<void>> {
  for (const change of changes) {
    if (change.content === null || change.objectId === null) {
      continue;
    }
    const written = await RunGit(repoDir, ["hash-object", "-w", "-t", "blob", "--stdin"], { input: change.content });
    if (!written.ok) {
      return written;
    }
    if (written.value.trim() !== change.objectId) {
      return Err(MakeError("integrity_failure", "BLOB_ID_MISMATCH", `Stored blob for ${change.path} does not match the scanned content`));
    }
  }
  return Ok(undefined);
}

function IndexInfo(changes: readonly CandidateDiffEntry[], nullObjectId: string): string {
  return changes
    .map((change) =>
      change.kind === "deleted" || change.mode === null || change.objectId === null
        ? `0 ${nullObjectId}\t${change.path}\0`
        : `${change.mode} ${change.objectId}\t${change.path}\0`,
    )
    .join("");
}

async function WriteCandidateTree(
  repoDir: string,
  workspace: CandidateWorkspace,
  baseCommit: string,
  changes: readonly CandidateDiffEntry[],
): Promise<Result<string>> {
  const env = { GIT_INDEX_FILE: join(workspace.scratchDir, "candidate.index") };
  const read = await RunGit(repoDir, ["read-tree", "--end-of-options", baseCommit], { env });
  if (!read.ok) {
    return read;
  }
  const nullObjectId = "0".repeat(baseCommit.length);
  const updated = await RunGit(repoDir, ["update-index", "-z", "--index-info"], { env, input: IndexInfo(changes, nullObjectId) });
  if (!updated.ok) {
    return updated;
  }
  const tree = await RunGit(repoDir, ["write-tree"], { env });
  return tree.ok ? Ok(tree.value.trim()) : tree;
}

async function CommitTree(
  repoDir: string,
  tree: string,
  baseCommit: string,
  change: ChangeRecord,
  identity: CommitIdentity,
): Promise<Result<string>> {
  const baseTime = await RunGit(repoDir, ["show", "-s", "--format=%ct", "--end-of-options", baseCommit]);
  if (!baseTime.ok) {
    return baseTime;
  }
  const date = `${baseTime.value.trim()} +0000`;
  const message = [
    `Rainbase candidate for change ${change.changeId}`,
    "",
    `Finding: ${change.findingId}`,
    `Scope digest: ${change.scopeDigest}`,
    "",
  ].join("\n");
  const committed = await RunGit(repoDir, ["commit-tree", tree, "-p", baseCommit, "-F", "-"], {
    input: message,
    env: {
      GIT_AUTHOR_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: identity.name,
      GIT_COMMITTER_EMAIL: identity.email,
      GIT_COMMITTER_DATE: date,
    },
  });
  return committed.ok ? Ok(committed.value.trim()) : committed;
}

async function PublishBranch(repoDir: string, branchRef: string, commit: string, nullObjectId: string): Promise<Result<DiffViolation | null>> {
  const created = await RunGit(repoDir, ["update-ref", branchRef, commit, nullObjectId]);
  if (created.ok) {
    return Ok(null);
  }
  const existing = await RunGit(repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", branchRef]);
  if (existing.ok && existing.value.trim() === commit) {
    return Ok(null);
  }
  if (!existing.ok) {
    return created;
  }
  return Ok({
    code: "CANDIDATE_BRANCH_CONFLICT",
    path: branchRef,
    detail: `Branch already points at ${existing.value.trim()}, not ${commit}`,
  });
}

export async function BuildCandidateCommit(input: BuildCandidateCommitInput): Promise<Result<CandidateBuildOutcome>> {
  const identity = ValidateIdentity(input.identity);
  if (!identity.ok) {
    return identity;
  }
  const limits = input.limits ?? DEFAULT_TREE_LIMITS;
  if (input.workspace.baseCommit !== input.expectedBaseCommit) {
    return Refuse([
      {
        code: "BASE_COMMIT_DRIFT",
        path: "",
        detail: `Workspace was exported from ${input.workspace.baseCommit}, change expects ${input.expectedBaseCommit}`,
      },
    ]);
  }
  const base = await ResolveCommit(input.repoDir, input.expectedBaseCommit);
  if (!base.ok) {
    return base;
  }
  const baseTree = await ReadBaseTree(input.repoDir, base.value, limits);
  if (!baseTree.ok) {
    return baseTree;
  }
  const scan = ScanCandidateTree(input.workspace.candidateTreeDir, input.workspace.objectFormat, limits);
  if (!scan.ok) {
    return scan;
  }
  const diff = ComputeCandidateDiff(baseTree.value, scan.value.entries);
  const violations: DiffViolation[] = [...scan.value.violations, ...diff.violations];
  const changedPaths: ChangedPath[] = diff.changes.map((change) => ({ path: change.path, kind: change.kind }));
  if (violations.length === 0) {
    const policy = CheckCandidateChangeSet(input.change, changedPaths);
    if (!policy.ok) {
      violations.push({ code: policy.error.code, path: "", detail: policy.error.message });
    }
  }
  if (violations.length > 0) {
    return Refuse(violations);
  }

  const blobs = await WriteBlobs(input.repoDir, diff.changes);
  if (!blobs.ok) {
    return blobs;
  }
  const tree = await WriteCandidateTree(input.repoDir, input.workspace, base.value, diff.changes);
  if (!tree.ok) {
    return tree;
  }
  const commit = await CommitTree(input.repoDir, tree.value, base.value, input.change, input.identity);
  if (!commit.ok) {
    return commit;
  }
  const branchRef = CandidateBranchRef(input.change.changeId);
  const published = await PublishBranch(input.repoDir, branchRef, commit.value, "0".repeat(base.value.length));
  if (!published.ok) {
    return published;
  }
  if (published.value !== null) {
    return Refuse([published.value]);
  }
  const patch = await RunGitBytes(input.repoDir, [
    "diff-tree",
    "-p",
    "--binary",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    base.value,
    commit.value,
  ]);
  if (!patch.ok) {
    return patch;
  }
  return Ok({
    kind: "built",
    candidate: {
      commit: commit.value,
      tree: tree.value,
      baseCommit: base.value,
      branchRef,
      changedPaths,
      patch: patch.value,
      patchDigest: SHA256Hex(patch.value),
    },
  });
}
