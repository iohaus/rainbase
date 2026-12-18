import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AsApprovalId, AsArtifactId, AsAttemptId, AsChangeId, AsOperationId, AsTaskId, AsFindingId, AsMissionRevisionId, AsPolicyId, AsSnapshotId, SHA256Hex, type ChangeRecord, type ExternalOperationRecord } from "../../src/state/index.ts";
import { FakeGitHub } from "../support/fake-github.ts";
import {
  BuildDraftDescription,
  BuildReviewDescription,
  CheckPromotionAllowed,
  EnsureDraftPullRequest,
  PromoteToReadyForReview,
  CandidatePullRequestTools,
  PushCandidateBranch,
  ReconcilePush,
  type CandidateRemote,
  type GitHubPullRequestSummary,
} from "../../src/tools/github/index.ts";

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" };
const BRANCH = "rainbase/change-m-1-change-1-0123456789ab";
const BRANCH_REF = `refs/heads/${BRANCH}`;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function Git(dir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
}

function Setup(): { readonly repoDir: string; readonly bareDir: string; readonly base: string; readonly candidate: string; readonly other: string; readonly remote: CandidateRemote } {
  const repoDir = mkdtempSync(join(tmpdir(), "rainbase-pr-repo-"));
  const bareDir = mkdtempSync(join(tmpdir(), "rainbase-pr-remote-"));
  tempDirs.push(repoDir, bareDir);
  Git(bareDir, ["init", "-q", "--bare", "-b", "main"]);
  Git(repoDir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n");
  Git(repoDir, ["add", "-A"]);
  Git(repoDir, ["commit", "-q", "-m", "base"]);
  const base = Git(repoDir, ["rev-parse", "HEAD"]);
  Git(repoDir, ["push", "-q", bareDir, "main"]);
  const tree = Git(repoDir, ["rev-parse", "HEAD^{tree}"]);
  const candidate = Git(repoDir, ["commit-tree", tree, "-p", base, "-m", "candidate"]);
  const other = Git(repoDir, ["commit-tree", tree, "-p", base, "-m", "other candidate"]);
  return { repoDir, bareDir, base, candidate, other, remote: { url: bareDir, owner: "example", repo: "target", baseBranch: "main", tokenEnvName: null } };
}

function MakeChange(status: ChangeRecord["status"], commit: string, base: string): ChangeRecord {
  return {
    changeId: AsChangeId("m-1:change:1"),
    createdInRevision: AsMissionRevisionId("rev-1"),
    findingId: AsFindingId("f-1"),
    snapshotId: AsSnapshotId("snap-1"),
    permittedPaths: ["a.ts"],
    intendedEffect: "Remove the unused constant",
    acceptanceCriteria: "Tests pass",
    requiredChecks: ["build_and_tests", "sonarqube_quality_gate"],
    remediationClass: "maintainability",
    declaredRisk: "low_bounded",
    proposedBy: { actorId: "planner", role: "agent" },
    scopeDigest: SHA256Hex("scope"),
    status,
    authorization: { basis: "human_approval", policyId: AsPolicyId("pol-1"), approvalId: AsApprovalId("apr-1") },
    candidate: { commit, baseCommit: base, changedPaths: [{ path: "a.ts", kind: "modified" }], diffDigest: SHA256Hex("diff"), diffArtifactId: AsArtifactId("x-diff") },
    checkResults: [
      { kind: "build_and_tests", candidateCommit: commit, outcome: "pass", evidenceArtifactIds: [AsArtifactId("x-tests")], summary: "ok", recordedAtUtc: "2026-12-18T10:00:00.000Z" },
      { kind: "sonarqube_quality_gate", candidateCommit: commit, outcome: "pass", evidenceArtifactIds: [AsArtifactId("x-gate")], summary: "ok", recordedAtUtc: "2026-12-18T10:00:00.000Z" },
    ],
    closingReason: null,
  };
}

const EVIDENCE = { sonarIssueKey: "AYx-issue-1", analysisId: "AYx-analysis-9", testArtifactDigest: SHA256Hex("tests"), reviewSummary: "Reviewer found no scope violations." };

describe("Candidate branch push", () => {
  it("pushes once, treats a repeat as already done, and refuses to overwrite a different commit", async () => {
    const { repoDir, bareDir, candidate, other, remote } = Setup();
    const first = await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate);
    expect(first.ok && first.value).toEqual({ pushed: true, remoteSha: candidate });
    expect(Git(bareDir, ["rev-parse", BRANCH_REF])).toBe(candidate);
    const repeat = await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate);
    expect(repeat.ok && repeat.value).toEqual({ pushed: false, remoteSha: candidate });
    const conflict = await PushCandidateBranch(repoDir, remote, BRANCH_REF, other);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("CANDIDATE_BRANCH_CONFLICT");
    expect(Git(bareDir, ["rev-parse", BRANCH_REF])).toBe(candidate);
  });

  it("pushes only Rainbase candidate branches to credential-free remotes", async () => {
    const { repoDir, candidate, remote } = Setup();
    const main = await PushCandidateBranch(repoDir, remote, "refs/heads/main", candidate);
    expect(!main.ok && main.error.code).toBe("INVALID_CANDIDATE_BRANCH");
    const embedded = await PushCandidateBranch(repoDir, { ...remote, url: "https://user:secret@github.com/example/target.git" }, BRANCH_REF, candidate);
    expect(!embedded.ok && embedded.error.code).toBe("INVALID_CANDIDATE_REMOTE");
    const missingToken = await PushCandidateBranch(repoDir, { ...remote, url: "https://github.com/example/target.git", tokenEnvName: "RAINBASE_TEST_UNSET_TOKEN" }, BRANCH_REF, candidate);
    expect(!missingToken.ok && missingToken.error.code).toBe("MISSING_PUSH_CREDENTIAL");
  });
});

describe("Draft validation pull request lifecycle", () => {
  it("creates the draft once and reuses it on retry, requesting no reviewers", async () => {
    const { repoDir, bareDir, base, candidate, remote } = Setup();
    expect((await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate)).ok).toBe(true);
    const github = new FakeGitHub(bareDir);
    const client = github.Client();
    const input = { branch: BRANCH, title: "Rainbase candidate", body: BuildDraftDescription(MakeChange("validating", candidate, base)), expectedHeadSha: candidate };
    const first = await EnsureDraftPullRequest(client, remote, input);
    const second = await EnsureDraftPullRequest(client, remote, input);
    expect(first.ok && first.value.created).toBe(true);
    expect(second.ok && second.value.created).toBe(false);
    expect(first.ok && second.ok && first.value.pullRequest.number === second.value.pullRequest.number).toBe(true);
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]?.draft).toBe(true);
    expect(github.requests.filter((request) => request.method === "POST")).toHaveLength(1);
    expect(github.requests.some((request) => request.path.includes("requested_reviewers"))).toBe(false);
  });

  it("reconciles a create whose response was lost instead of creating a duplicate", async () => {
    const { repoDir, bareDir, candidate, remote } = Setup();
    expect((await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate)).ok).toBe(true);
    const github = new FakeGitHub(bareDir);
    github.dropNextCreateResponse = true;
    const result = await EnsureDraftPullRequest(github.Client(), remote, { branch: BRANCH, title: "t", body: "b", expectedHeadSha: candidate });
    expect(result.ok && result.value.created).toBe(true);
    expect(github.pulls).toHaveLength(1);
  });

  it("refuses a pull request whose head is not the candidate commit", async () => {
    const { repoDir, bareDir, candidate, other, remote } = Setup();
    expect((await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate)).ok).toBe(true);
    const github = new FakeGitHub(bareDir);
    expect((await EnsureDraftPullRequest(github.Client(), remote, { branch: BRANCH, title: "t", body: "b", expectedHeadSha: candidate })).ok).toBe(true);
    Git(repoDir, ["push", "-q", "--force", bareDir, `${other}:${BRANCH_REF}`]);
    const pull = github.pulls[0];
    if (pull !== undefined) pull.head.sha = other;
    const mismatch = await EnsureDraftPullRequest(github.Client(), remote, { branch: BRANCH, title: "t", body: "b", expectedHeadSha: candidate });
    expect(!mismatch.ok && mismatch.error.code).toBe("CANDIDATE_PR_HEAD_MISMATCH");
  });

  it("does not treat a draft as review-ready and promotes only a review-ready change at the same commit", async () => {
    const { repoDir, bareDir, base, candidate, other, remote } = Setup();
    expect((await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate)).ok).toBe(true);
    const github = new FakeGitHub(bareDir);
    const client = github.Client();
    const draft = await EnsureDraftPullRequest(client, remote, { branch: BRANCH, title: "t", body: "b", expectedHeadSha: candidate });
    if (!draft.ok) throw new Error(draft.error.message);
    const pr: GitHubPullRequestSummary = draft.value.pullRequest;
    expect(CheckPromotionAllowed(MakeChange("validating", candidate, base), pr).ok).toBe(false);
    expect(CheckPromotionAllowed(MakeChange("review_ready", other, base), pr).ok).toBe(false);
    expect(CheckPromotionAllowed(MakeChange("review_ready", candidate, base), { ...pr, state: "closed" }).ok).toBe(false);
    const change = MakeChange("review_ready", candidate, base);
    expect(CheckPromotionAllowed(change, pr).ok).toBe(true);

    const body = BuildReviewDescription(change, EVIDENCE);
    expect(body).toContain(`Candidate commit: ${candidate}`);
    expect(body).toContain("SonarQube analysis: AYx-analysis-9");
    expect(body).toContain("- build_and_tests: pass (evidence x-tests)");
    const promoted = await PromoteToReadyForReview(client, remote, { branch: BRANCH, expectedHeadSha: candidate, title: "Rainbase candidate", body });
    expect(promoted.ok && promoted.value.draft).toBe(false);
    expect(github.pulls[0]?.draft).toBe(false);
    expect(github.pulls[0]?.body).toBe(body);
    expect(github.requests.some((request) => request.path.includes("/merge"))).toBe(false);

    const wrongHead = await PromoteToReadyForReview(client, remote, { branch: BRANCH, expectedHeadSha: other, title: "t", body });
    expect(!wrongHead.ok && wrongHead.error.code).toBe("CANDIDATE_PR_HEAD_MISMATCH");
  });

  it("reconciles interrupted push, draft and promotion operations from the remote state", async () => {
    const { repoDir, bareDir, candidate, other, remote } = Setup();
    expect(await ReconcilePush(repoDir, remote, BRANCH_REF, candidate)).toMatchObject({ status: "failed", note: "Remote branch does not exist" });
    expect((await PushCandidateBranch(repoDir, remote, BRANCH_REF, candidate)).ok).toBe(true);
    expect((await ReconcilePush(repoDir, remote, BRANCH_REF, candidate)).status).toBe("reconciled");
    expect((await ReconcilePush(repoDir, remote, BRANCH_REF, other)).status).toBe("failed");

    const github = new FakeGitHub(bareDir);
    const tools = CandidatePullRequestTools(repoDir, remote, github.Client());
    const byName = (name: string) => {
      const tool = tools.find((entry) => entry.name === name);
      if (tool?.Reconcile === undefined) throw new Error(`missing reconcile for ${name}`);
      return tool.Reconcile.bind(tool);
    };
    const args = { changeId: "m-1:change:1", branch: BRANCH, title: "t", body: "b", expectedHeadSha: candidate };
    const draftReconcile = byName("github_ensure_draft_pull_request");
    const readyReconcile = byName("github_mark_ready_for_review");
    const operation: ExternalOperationRecord = {
      operationId: AsOperationId("op-1"),
      operationKey: SHA256Hex("key"),
      taskId: AsTaskId("t-1"),
      attemptId: AsAttemptId("a-1"),
      kind: "github_ensure_draft_pull_request@1",
      externalSystem: "github",
      requestDigest: SHA256Hex("request"),
      idempotencyKey: "key",
      requestArgs: args,
      status: "unknown",
      receiptDigest: null,
      note: null,
    };
    expect((await draftReconcile(args, operation)).status).toBe("failed");
    expect((await EnsureDraftPullRequest(github.Client(), remote, { branch: BRANCH, title: "t", body: "b", expectedHeadSha: candidate })).ok).toBe(true);
    expect((await draftReconcile(args, operation)).status).toBe("reconciled");
    expect((await readyReconcile(args, operation)).status).toBe("failed");
    expect((await draftReconcile({ ...args, expectedHeadSha: other }, operation)).status).toBe("unknown");
    expect((await byName("github_push_candidate_branch")({ changeId: "c", branchRef: BRANCH_REF, commit: candidate }, operation)).status).toBe("reconciled");
  });
});
