import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Err, MakeError, Ok, type Result } from "../state/index.ts";
import { RunGit } from "../tools/git/index.ts";
import type { GitObjectFormat } from "./candidate-diff.ts";
import { DEFAULT_TREE_LIMITS, DetectObjectFormat, ExportBaseTree, ReadBaseTree, ResolveCommit, type TreeLimits } from "./candidate-tree.ts";

export interface CandidateWorkspace {
  readonly rootDir: string;
  readonly candidateTreeDir: string;
  readonly scratchDir: string;
  readonly baseCommit: string;
  readonly objectFormat: GitObjectFormat;
}

export interface ValidationWorktree {
  readonly repoDir: string;
  readonly dir: string;
  readonly commit: string;
}

const WORKSPACE_PREFIX = "rainbase-change-";

export async function PrepareCandidateWorkspace(
  repoDir: string,
  baseCommit: string,
  parentDir: string,
  limits: TreeLimits = DEFAULT_TREE_LIMITS,
): Promise<Result<CandidateWorkspace>> {
  const resolvedRepo = resolve(repoDir);
  const commit = await ResolveCommit(resolvedRepo, baseCommit);
  if (!commit.ok) {
    return commit;
  }
  const format = await DetectObjectFormat(resolvedRepo);
  if (!format.ok) {
    return format;
  }
  const base = await ReadBaseTree(resolvedRepo, commit.value, limits);
  if (!base.ok) {
    return base;
  }
  let workspace: CandidateWorkspace;
  try {
    mkdirSync(parentDir, { recursive: true });
    const rootDir = mkdtempSync(join(resolve(parentDir), WORKSPACE_PREFIX));
    workspace = {
      rootDir,
      candidateTreeDir: join(rootDir, "candidate"),
      scratchDir: join(rootDir, "scratch"),
      baseCommit: commit.value,
      objectFormat: format.value,
    };
    mkdirSync(workspace.scratchDir);
  } catch (error: unknown) {
    return Err(
      MakeError("persistence_failure", "WORKSPACE_CREATE_FAILED", "Could not create the candidate workspace", {
        reason: error instanceof Error ? error.message : "unknown",
      }),
    );
  }
  const exported = await ExportBaseTree(resolvedRepo, base.value, workspace.candidateTreeDir, limits);
  if (!exported.ok) {
    RemoveCandidateWorkspace(workspace);
    return exported;
  }
  return Ok(workspace);
}

export function RemoveCandidateWorkspace(workspace: CandidateWorkspace): void {
  rmSync(workspace.rootDir, { recursive: true, force: true });
}

export async function CheckoutValidationWorktree(repoDir: string, commit: string, dir: string): Promise<Result<ValidationWorktree>> {
  const resolvedRepo = resolve(repoDir);
  const resolvedCommit = await ResolveCommit(resolvedRepo, commit);
  if (!resolvedCommit.ok) {
    return resolvedCommit;
  }
  const target = resolve(dir);
  if (existsSync(target)) {
    return Err(MakeError("invalid_input", "WORKTREE_PATH_EXISTS", `Validation worktree path ${target} already exists`));
  }
  const added = await RunGit(resolvedRepo, ["worktree", "add", "--detach", "--end-of-options", target, resolvedCommit.value]);
  if (!added.ok) {
    return added;
  }
  const head = await RunGit(target, ["rev-parse", "HEAD"]);
  if (!head.ok || head.value.trim() !== resolvedCommit.value) {
    await RemoveValidationWorktree({ repoDir: resolvedRepo, dir: target, commit: resolvedCommit.value });
    return Err(MakeError("integrity_failure", "WORKTREE_HEAD_MISMATCH", "Validation worktree is not at the candidate commit"));
  }
  return Ok({ repoDir: resolvedRepo, dir: target, commit: resolvedCommit.value });
}

export async function RemoveValidationWorktree(worktree: ValidationWorktree): Promise<Result<void>> {
  const removed = await RunGit(worktree.repoDir, ["worktree", "remove", "--force", "--end-of-options", worktree.dir]);
  rmSync(worktree.dir, { recursive: true, force: true });
  const pruned = await RunGit(worktree.repoDir, ["worktree", "prune"]);
  if (!removed.ok) {
    return removed;
  }
  return pruned.ok ? Ok(undefined) : pruned;
}
