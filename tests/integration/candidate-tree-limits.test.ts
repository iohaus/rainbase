import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ComputeCandidateDiff,
  ComputeGitBlobId,
  ExportBaseTree,
  ReadBaseTree,
  ResolveCommit,
  ScanCandidateTree,
  type BaseTreeEntry,
  type TreeLimits,
} from "../../src/changes/index.ts";
import { FindGitExecutable } from "../../src/tools/git/index.ts";
import { ScopeOf } from "../support/test-scope.ts";

const GENEROUS: TreeLimits = { maxEntries: 1_000, maxFileBytes: 1_024, maxTotalBytes: 4_096, maxDepth: 8 };
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" };

function Code(result: { readonly ok: boolean; readonly error?: { readonly code: string } }): string {
  return result.ok ? "ok" : (result.error?.code ?? "unknown");
}

describe.concurrent("Candidate tree limits on untrusted worker output", () => {
  it("stops scanning trees that exceed the entry, file-size, total-size or depth limits", (context) => {
    const scope = ScopeOf(context);
    const many = scope.DataDir("rainbase-limit-entries-");
    for (let index = 0; index < 12; index += 1) writeFileSync(join(many, `f${String(index)}.ts`), "x");
    expect(Code(ScanCandidateTree(many, "sha1", { ...GENEROUS, maxEntries: 10 }))).toBe("TREE_TOO_LARGE");
    expect(Code(ScanCandidateTree(many, "sha1", GENEROUS))).toBe("ok");

    const big = scope.DataDir("rainbase-limit-file-");
    writeFileSync(join(big, "huge.ts"), "x".repeat(2_048));
    expect(Code(ScanCandidateTree(big, "sha1", GENEROUS))).toBe("FILE_TOO_LARGE");

    const total = scope.DataDir("rainbase-limit-total-");
    for (let index = 0; index < 5; index += 1) writeFileSync(join(total, `part${String(index)}.ts`), "y".repeat(1_000));
    expect(Code(ScanCandidateTree(total, "sha1", GENEROUS))).toBe("TREE_TOO_LARGE");

    const deep = scope.DataDir("rainbase-limit-depth-");
    let dir = deep;
    for (let level = 0; level < 10; level += 1) {
      dir = join(dir, `d${String(level)}`);
      mkdirSync(dir);
    }
    writeFileSync(join(dir, "leaf.ts"), "z");
    expect(Code(ScanCandidateTree(deep, "sha1", GENEROUS))).toBe("TREE_TOO_DEEP");
  });

  it("reports names that are not valid UTF-8 as violations rather than guessing a path", (context) => {
    const scope = ScopeOf(context);
    const root = scope.DataDir("rainbase-limit-utf8-");
    writeFileSync(Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([0xff, 0xfe]), Buffer.from(".ts")]), "x");
    writeFileSync(join(root, "good.ts"), "x");
    const scan = ScanCandidateTree(root, "sha1", GENEROUS);
    if (!scan.ok) throw new Error(scan.error.message);
    expect(scan.value.violations.map((violation) => violation.code)).toEqual(["NON_UTF8_PATH"]);
    expect(scan.value.entries.map((entry) => entry.path)).toEqual(["good.ts"]);
  });

  it("rejects abbreviated, unknown and non-commit object ids, and oversized base trees", async (context) => {
    const scope = ScopeOf(context);
    const repo = scope.DataDir("rainbase-limit-repo-");
    const git = (args: readonly string[]) => execFileSync("git", ["-C", repo, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
    git(["init", "-q", "-b", "main"]);
    for (let index = 0; index < 5; index += 1) writeFileSync(join(repo, `f${String(index)}.ts`), `${"x".repeat(600)}${String(index)}`);
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "base"]);
    const commit = git(["rev-parse", "HEAD"]);
    const tree = git(["rev-parse", "HEAD^{tree}"]);
    expect(Code(await ResolveCommit(repo, commit.slice(0, 12)))).toBe("INVALID_COMMIT_SHA");
    expect(Code(await ResolveCommit(repo, "c".repeat(40)))).toBe("COMMIT_NOT_FOUND");
    expect(Code(await ResolveCommit(repo, tree))).toBe("COMMIT_NOT_FOUND");
    expect(Code(await ReadBaseTree(repo, commit, { ...GENEROUS, maxEntries: 3 }))).toBe("TREE_TOO_LARGE");
    const base = await ReadBaseTree(repo, commit, GENEROUS);
    if (!base.ok) throw new Error(base.error.message);
    expect(Code(await ExportBaseTree(repo, base.value, join(scope.DataDir("rainbase-limit-export-"), "out"), { ...GENEROUS, maxTotalBytes: 1 }))).toBe(
      "GIT_COMMAND_LIMIT_EXCEEDED",
    );
  });

  it("refuses to materialise a base tree entry that would escape the export directory or touch .git", async (context) => {
    const scope = ScopeOf(context);
    const repo = scope.DataDir("rainbase-limit-escape-");
    execFileSync("git", ["-C", repo, "init", "-q"], { env: GIT_ENV });
    const blob = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], { env: GIT_ENV, input: "x", encoding: "utf8" }).trim();
    for (const path of ["../escape.ts", ".git/config", "a//b.ts"]) {
      const entries: readonly BaseTreeEntry[] = [{ kind: "file", path, mode: "100644", objectId: blob }];
      expect(Code(await ExportBaseTree(repo, entries, join(scope.DataDir("rainbase-limit-target-"), "out"))), path).toBe("UNSAFE_TREE_PATH");
    }
  });

  it("forbids changes inside submodules and the removal of symbolic links", () => {
    const blob = ComputeGitBlobId("sha1", Buffer.from("x"));
    const base: readonly BaseTreeEntry[] = [
      { kind: "submodule", path: "vendor/lib", objectId: "a".repeat(40) },
      { kind: "symlink", path: "src/alias.ts", objectId: blob },
      { kind: "file", path: "src/keep.ts", mode: "100644", objectId: blob },
    ];
    const diff = ComputeCandidateDiff(base, [
      { kind: "file", path: "vendor/lib/patched.ts", mode: "100644", objectId: blob, content: Buffer.from("x") },
      { kind: "file", path: "src/keep.ts", mode: "100644", objectId: blob, content: Buffer.from("x") },
    ]);
    expect(diff.violations.map((violation) => [violation.code, violation.path])).toEqual([
      ["SYMLINK_REMOVED", "src/alias.ts"],
      ["SUBMODULE_MODIFIED", "vendor/lib/patched.ts"],
    ]);
    expect(diff.changes).toEqual([]);
  });

  it("finds git only as an executable file in the fixed directories, in order", (context) => {
    const scope = ScopeOf(context);
    const empty = scope.DataDir("rainbase-git-empty-");
    const notExecutable = scope.DataDir("rainbase-git-plain-");
    writeFileSync(join(notExecutable, "git"), "#!/bin/sh\n", { mode: 0o644 });
    const asDirectory = scope.DataDir("rainbase-git-dir-");
    mkdirSync(join(asDirectory, "git"));
    const real = scope.DataDir("rainbase-git-real-");
    writeFileSync(join(real, "git"), "#!/bin/sh\n", { mode: 0o755 });
    const shadow = scope.DataDir("rainbase-git-shadow-");
    writeFileSync(join(shadow, "git"), "#!/bin/sh\n", { mode: 0o755 });
    const found = FindGitExecutable([empty, notExecutable, asDirectory, real, shadow]);
    expect(found.ok && found.value).toBe(join(real, "git"));
    expect(Code(FindGitExecutable([empty, notExecutable, asDirectory]))).toBe("GIT_NOT_FOUND");
    const system = FindGitExecutable();
    expect(system.ok && system.value.startsWith("/")).toBe(true);
  });
});
