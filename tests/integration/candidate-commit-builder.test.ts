import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuildCandidateCommit,
  CheckoutValidationWorktree,
  ComputeCandidateDiff,
  PrepareCandidateWorkspace,
  ReadBaseTree,
  RemoveCandidateWorkspace,
  RemoveValidationWorktree,
  ScanCandidateTree,
  type CandidateBuildOutcome,
  type CandidateWorkspace,
} from "../../src/changes/index.ts";
import { CandidateBranchRef } from "../../src/tools/git/index.ts";
import { AsChangeId, AsPolicyId, SHA256Hex, type ChangeRecord, type Result } from "../../src/state/index.ts";
import { AsApprovalId, AsFindingId, AsMissionRevisionId, AsSnapshotId } from "../../src/state/ids.ts";

const IDENTITY = { name: "Rainbase Candidate", email: "candidates@rainbase.invalid" };
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};
const tempDirs: string[] = [];
const workspaces: CandidateWorkspace[] = [];

function Git(repoDir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repoDir, "-c", "core.safecrlf=false", ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
}

function TempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function CreateFixtureRepo(): { readonly repoDir: string; readonly base: string } {
  const repoDir = TempDir("rainbase-fixture-repo-");
  Git(repoDir, ["init", "-q", "-b", "main"]);
  mkdirSync(join(repoDir, "src/lib"), { recursive: true });
  mkdirSync(join(repoDir, ".github/workflows"), { recursive: true });
  writeFileSync(join(repoDir, "src/lib/format.ts"), "export function Format(value: number): string {\n  const unused = 1;\n  return String(value);\n}\n");
  writeFileSync(join(repoDir, "src/lib/keep.ts"), "export const KEEP = true;\n");
  writeFileSync(join(repoDir, "src/lib/run.sh"), "#!/bin/sh\necho run\n");
  chmodSync(join(repoDir, "src/lib/run.sh"), 0o755);
  writeFileSync(join(repoDir, "src/lib/crlf.txt"), "line\n");
  writeFileSync(join(repoDir, "src/lib/hidden.txt"), "export-ignored but tracked\n");
  writeFileSync(join(repoDir, ".gitattributes"), "src/lib/hidden.txt export-ignore\nsrc/lib/crlf.txt eol=crlf\n");
  writeFileSync(join(repoDir, "package.json"), "{\"name\":\"fixture\"}\n");
  writeFileSync(join(repoDir, ".github/workflows/ci.yml"), "on: push\n");
  symlinkSync("keep.ts", join(repoDir, "src/lib/alias.ts"));
  Git(repoDir, ["add", "-A"]);
  Git(repoDir, ["commit", "-q", "-m", "fixture"]);
  return { repoDir, base: Git(repoDir, ["rev-parse", "HEAD"]) };
}

function MakeChange(basis: "policy_envelope" | "human_approval", permittedPaths: readonly string[] = ["src/lib"]): ChangeRecord {
  return {
    changeId: AsChangeId("m-1:change:7"),
    createdInRevision: AsMissionRevisionId("rev-1"),
    findingId: AsFindingId("f-1"),
    snapshotId: AsSnapshotId("snap-1"),
    permittedPaths,
    intendedEffect: "Remove the unused variable",
    acceptanceCriteria: "Tests pass",
    requiredChecks: ["build_and_tests", "sonarqube_quality_gate"],
    remediationClass: "maintainability",
    declaredRisk: "low_bounded",
    proposedBy: { actorId: "planner", role: "agent" },
    scopeDigest: SHA256Hex("scope"),
    status: "executing",
    authorization:
      basis === "policy_envelope"
        ? { basis, policyId: AsPolicyId("pol-1"), envelopeDigest: SHA256Hex("envelope") }
        : { basis, policyId: AsPolicyId("pol-1"), approvalId: AsApprovalId("apr-1") },
    candidate: null,
    checkResults: [],
    closingReason: null,
  };
}

async function Prepare(repoDir: string, base: string): Promise<CandidateWorkspace> {
  const prepared = await PrepareCandidateWorkspace(repoDir, base, TempDir("rainbase-workspaces-"));
  if (!prepared.ok) throw new Error(prepared.error.message);
  workspaces.push(prepared.value);
  return prepared.value;
}

function Outcome(result: Result<CandidateBuildOutcome>): CandidateBuildOutcome {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function RefusalCodes(outcome: CandidateBuildOutcome): readonly string[] {
  return outcome.kind === "refused" ? outcome.violations.map((violation) => violation.code) : [];
}

function CandidateRefs(repoDir: string): string {
  return Git(repoDir, ["for-each-ref", "--format=%(refname)", "refs/heads/rainbase"]);
}

function FixFormat(workspace: CandidateWorkspace): void {
  writeFileSync(join(workspace.candidateTreeDir, "src/lib/format.ts"), "export function Format(value: number): string {\n  return String(value);\n}\n");
}

afterEach(() => {
  for (const workspace of workspaces.splice(0)) RemoveCandidateWorkspace(workspace);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Candidate workspace export", () => {
  it("exports the exact base blobs, ignoring export-ignore and end-of-line attributes, with no git metadata", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const workspace = await Prepare(repoDir, base);
    expect(existsSync(join(workspace.candidateTreeDir, ".git"))).toBe(false);
    expect(readFileSync(join(workspace.candidateTreeDir, "src/lib/hidden.txt"), "utf8")).toBe("export-ignored but tracked\n");
    expect(readFileSync(join(workspace.candidateTreeDir, "src/lib/crlf.txt"), "utf8")).toBe("line\n");
    const baseTree = await ReadBaseTree(repoDir, base);
    const scan = ScanCandidateTree(workspace.candidateTreeDir, workspace.objectFormat);
    if (!baseTree.ok || !scan.ok) throw new Error("scan failed");
    expect(ComputeCandidateDiff(baseTree.value, scan.value.entries)).toEqual({ changes: [], violations: [] });
  });

  it("rejects mutable or unknown base references", async () => {
    const { repoDir } = CreateFixtureRepo();
    expect((await PrepareCandidateWorkspace(repoDir, "main", TempDir("rainbase-ws-"))).ok).toBe(false);
    expect((await PrepareCandidateWorkspace(repoDir, "b".repeat(40), TempDir("rainbase-ws-"))).ok).toBe(false);
  });
});

describe("Candidate commit builder", () => {
  it("creates a deterministic candidate commit on a Rainbase-owned branch without moving HEAD", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const first = await Prepare(repoDir, base);
    FixFormat(first);
    const built = Outcome(await BuildCandidateCommit({ repoDir, workspace: first, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY }));
    expect(built.kind).toBe("built");
    if (built.kind !== "built") return;
    expect(built.candidate.changedPaths).toEqual([{ path: "src/lib/format.ts", kind: "modified" }]);
    expect(Git(repoDir, ["rev-parse", `${built.candidate.commit}^`])).toBe(base);
    expect(Git(repoDir, ["rev-parse", built.candidate.branchRef])).toBe(built.candidate.commit);
    expect(Git(repoDir, ["rev-parse", "HEAD"])).toBe(base);
    expect(Git(repoDir, ["status", "--porcelain"])).toBe("");
    expect(built.candidate.patch.toString("utf8")).toContain("-  const unused = 1;");
    expect(built.candidate.patchDigest).toBe(SHA256Hex(built.candidate.patch));

    const second = await Prepare(repoDir, base);
    FixFormat(second);
    const rebuilt = Outcome(await BuildCandidateCommit({ repoDir, workspace: second, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY }));
    expect(rebuilt.kind === "built" && rebuilt.candidate.commit).toBe(built.candidate.commit);
  });

  it("refuses a different candidate for a branch that already holds another commit", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const first = await Prepare(repoDir, base);
    FixFormat(first);
    expect(Outcome(await BuildCandidateCommit({ repoDir, workspace: first, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY })).kind).toBe("built");
    const other = await Prepare(repoDir, base);
    writeFileSync(join(other.candidateTreeDir, "src/lib/keep.ts"), "export const KEEP = false;\n");
    const conflict = Outcome(await BuildCandidateCommit({ repoDir, workspace: other, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY }));
    expect(RefusalCodes(conflict)).toEqual(["CANDIDATE_BRANCH_CONFLICT"]);
  });

  it("refuses prohibited paths, symlink escapes, special files, git metadata, generated and secret files without creating a commit", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const cases: readonly [string, (dir: string) => void, string][] = [
      ["write outside permitted paths", (dir) => { writeFileSync(join(dir, "README.md"), "x\n"); }, "PATH_OUTSIDE_PERMITTED_PATHS"],
      ["edit CI configuration", (dir) => { writeFileSync(join(dir, ".github/workflows/ci.yml"), "on: pull_request\n"); }, "PATH_OUTSIDE_PERMITTED_PATHS"],
      ["new symlink to a host secret", (dir) => { symlinkSync("/etc/passwd", join(dir, "src/lib/secret.ts")); }, "SYMLINK_INTRODUCED"],
      ["retarget an existing symlink", (dir) => { unlinkSync(join(dir, "src/lib/alias.ts")); symlinkSync("../../../etc/shadow", join(dir, "src/lib/alias.ts")); }, "SYMLINK_CHANGED"],
      ["replace a file by a symlink", (dir) => { unlinkSync(join(dir, "src/lib/keep.ts")); symlinkSync("/root", join(dir, "src/lib/keep.ts")); }, "TYPE_CHANGED"],
      ["named pipe", (dir) => { execFileSync("mkfifo", [join(dir, "src/lib/pipe")]); }, "SPECIAL_FILE"],
      ["nested git metadata", (dir) => { mkdirSync(join(dir, "src/lib/.git")); writeFileSync(join(dir, "src/lib/.git/config"), "[core]\n"); }, "GIT_METADATA"],
      ["generated build output", (dir) => { mkdirSync(join(dir, "src/lib/dist")); writeFileSync(join(dir, "src/lib/dist/out.js"), "x\n"); }, "GENERATED_FILE"],
      ["secret file inside permitted paths", (dir) => { writeFileSync(join(dir, "src/lib/.env"), "TOKEN=x\n"); }, "SENSITIVE_PATH_REQUIRES_APPROVAL"],
      ["non-canonical file name", (dir) => { writeFileSync(join(dir, "src/lib/back\\slash.ts"), "x\n"); }, "NON_CANONICAL_PATH"],
      ["deletion under policy-only authorization", (dir) => { unlinkSync(join(dir, "src/lib/keep.ts")); }, "DELETION_REQUIRES_APPROVAL"],
    ];
    for (const [label, mutate, code] of cases) {
      const workspace = await Prepare(repoDir, base);
      mutate(workspace.candidateTreeDir);
      const outcome = Outcome(await BuildCandidateCommit({ repoDir, workspace, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY }));
      expect(RefusalCodes(outcome), label).toContain(code);
    }
    expect(CandidateRefs(repoDir)).toBe("");
  });

  it("refuses a workspace exported from another base commit", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const workspace = await Prepare(repoDir, base);
    writeFileSync(join(repoDir, "src/lib/keep.ts"), "export const KEEP = 2;\n");
    Git(repoDir, ["commit", "-q", "-am", "moved"]);
    const moved = Git(repoDir, ["rev-parse", "HEAD"]);
    FixFormat(workspace);
    const outcome = Outcome(await BuildCandidateCommit({ repoDir, workspace, change: MakeChange("policy_envelope"), expectedBaseCommit: moved, identity: IDENTITY }));
    expect(RefusalCodes(outcome)).toEqual(["BASE_COMMIT_DRIFT"]);
    expect(CandidateRefs(repoDir)).toBe("");
  });

  it("allows a deletion and a mode change only when a human approved the change", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const workspace = await Prepare(repoDir, base);
    unlinkSync(join(workspace.candidateTreeDir, "src/lib/keep.ts"));
    chmodSync(join(workspace.candidateTreeDir, "src/lib/run.sh"), 0o644);
    const outcome = Outcome(await BuildCandidateCommit({ repoDir, workspace, change: MakeChange("human_approval"), expectedBaseCommit: base, identity: IDENTITY }));
    expect(outcome.kind).toBe("built");
    if (outcome.kind !== "built") return;
    expect(outcome.candidate.changedPaths).toEqual([
      { path: "src/lib/keep.ts", kind: "deleted" },
      { path: "src/lib/run.sh", kind: "modified" },
    ]);
    expect(Git(repoDir, ["ls-tree", outcome.candidate.commit, "src/lib/run.sh"])).toMatch(/^100644 /);
  });

  it("refuses an empty candidate", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const workspace = await Prepare(repoDir, base);
    const outcome = Outcome(await BuildCandidateCommit({ repoDir, workspace, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY }));
    expect(RefusalCodes(outcome)).toEqual(["EMPTY_CANDIDATE"]);
  });

  it("checks out the candidate for validation without running repository hooks, and cleans up", async () => {
    const { repoDir, base } = CreateFixtureRepo();
    const marker = join(TempDir("rainbase-hook-marker-"), "ran");
    writeFileSync(join(repoDir, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(repoDir, ".git/hooks/post-checkout"), 0o755);
    const workspace = await Prepare(repoDir, base);
    FixFormat(workspace);
    const built = Outcome(await BuildCandidateCommit({ repoDir, workspace, change: MakeChange("policy_envelope"), expectedBaseCommit: base, identity: IDENTITY }));
    if (built.kind !== "built") throw new Error("expected a candidate");
    const worktreeDir = join(TempDir("rainbase-validation-"), "checkout");
    const worktree = await CheckoutValidationWorktree(repoDir, built.candidate.commit, worktreeDir);
    if (!worktree.ok) throw new Error(worktree.error.message);
    expect(readFileSync(join(worktreeDir, "src/lib/format.ts"), "utf8")).not.toContain("unused");
    expect(existsSync(marker)).toBe(false);
    expect((await RemoveValidationWorktree(worktree.value)).ok).toBe(true);
    expect(existsSync(worktreeDir)).toBe(false);
    expect(Git(repoDir, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
  });

  it("derives a valid, stable branch name from any change identifier", () => {
    const ref = CandidateBranchRef("m-1:change:7");
    expect(ref).toBe(CandidateBranchRef("m-1:change:7"));
    expect(ref).not.toBe(CandidateBranchRef("m-1/change/7"));
    expect(() => execFileSync("git", ["check-ref-format", ref])).not.toThrow();
  });
});
