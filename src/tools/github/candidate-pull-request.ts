import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  Err,
  MakeError,
  Ok,
  type Actor,
  type CanonicalValue,
  type ChangeRecord,
  type ChangeStatus,
  type Mission,
  type Result,
  SHA256Hex,
} from "../../state/index.ts";
import type { ReconcileOutcome, ToolHandlerOutcome, ToolRegistration } from "../gateway/index.ts";
import { CandidateBranchRef, RunGit, type GitCommandOptions } from "../git/index.ts";
import type { GitHubClient, GitHubPullRequestSummary } from "./github-client.ts";

export interface CandidateRemote {
  readonly url: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly tokenEnvName: string | null;
}

export interface PushOutcome {
  readonly pushed: boolean;
  readonly remoteSha: string;
}

export interface EnsureDraftInput {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly expectedHeadSha: string;
}

export interface DraftOutcome {
  readonly pullRequest: GitHubPullRequestSummary;
  readonly created: boolean;
}

export interface ReviewEvidence {
  readonly sonarIssueKey: string | null;
  readonly analysisId: string | null;
  readonly testArtifactDigest: string | null;
  readonly reviewSummary: string;
}

const BRANCH_REF_PREFIX = "refs/heads/";
const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_PATTERN = /^rainbase\/change-[A-Za-z0-9_-]{1,80}$/;
const TOKEN_ENV_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
const MAX_TEXT_LENGTH = 60_000;
const REMOTE_TIMEOUT_MS = 120_000;

function ValidateRemote(remote: CandidateRemote): Result<void> {
  const local = isAbsolute(remote.url);
  let httpsRemote = false;
  if (!local) {
    try {
      const parsed = new URL(remote.url);
      httpsRemote = parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
    } catch {
      httpsRemote = false;
    }
  }
  if (!local && !httpsRemote) {
    return Err(MakeError("invalid_input", "INVALID_CANDIDATE_REMOTE", "Candidate remote must be an https URL without credentials or a local path"));
  }
  if (!NAME_PATTERN.test(remote.owner) || !NAME_PATTERN.test(remote.repo) || !NAME_PATTERN.test(remote.baseBranch)) {
    return Err(MakeError("invalid_input", "INVALID_CANDIDATE_REMOTE", "Candidate remote owner, repository or base branch is invalid"));
  }
  if (remote.tokenEnvName !== null && !TOKEN_ENV_PATTERN.test(remote.tokenEnvName)) {
    return Err(MakeError("invalid_input", "INVALID_CANDIDATE_REMOTE", "Token environment variable name is invalid"));
  }
  return Ok(undefined);
}

function RemoteGitOptions(remote: CandidateRemote): Result<GitCommandOptions> {
  if (remote.tokenEnvName === null || isAbsolute(remote.url)) {
    return Ok({ allowNetwork: true, timeoutMs: REMOTE_TIMEOUT_MS });
  }
  const token = process.env[remote.tokenEnvName];
  if (token === undefined || token.trim().length === 0) {
    return Err(MakeError("invalid_input", "MISSING_PUSH_CREDENTIAL", `Environment variable ${remote.tokenEnvName} is not set`));
  }
  const origin = new URL(remote.url).origin;
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return Ok({
    allowNetwork: true,
    timeoutMs: REMOTE_TIMEOUT_MS,
    env: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    },
  });
}

export function BranchNameFromRef(branchRef: string): Result<string> {
  const branch = branchRef.startsWith(BRANCH_REF_PREFIX) ? branchRef.slice(BRANCH_REF_PREFIX.length) : "";
  if (!BRANCH_PATTERN.test(branch)) {
    return Err(MakeError("invalid_input", "INVALID_CANDIDATE_BRANCH", "Only Rainbase candidate branches can be pushed", { branchRef }));
  }
  return Ok(branch);
}

async function ReadRemoteSha(repoDir: string, remote: CandidateRemote, branchRef: string, options: GitCommandOptions): Promise<Result<string | null>> {
  const listed = await RunGit(repoDir, ["ls-remote", "--refs", "--end-of-options", remote.url, branchRef], options);
  if (!listed.ok) {
    return listed;
  }
  const line = listed.value.split("\n").find((entry) => entry.endsWith(`\t${branchRef}`));
  return Ok(line?.split("\t")[0] ?? null);
}

export async function PushCandidateBranch(repoDir: string, remote: CandidateRemote, branchRef: string, commit: string): Promise<Result<PushOutcome>> {
  const valid = ValidateRemote(remote);
  if (!valid.ok) {
    return valid;
  }
  const branch = BranchNameFromRef(branchRef);
  if (!branch.ok) {
    return branch;
  }
  if (!COMMIT_PATTERN.test(commit)) {
    return Err(MakeError("invalid_input", "INVALID_COMMIT_SHA", "Candidate commit must be a full SHA"));
  }
  const options = RemoteGitOptions(remote);
  if (!options.ok) {
    return options;
  }
  const before = await ReadRemoteSha(repoDir, remote, branchRef, options.value);
  if (!before.ok) {
    return before;
  }
  if (before.value === commit) {
    return Ok({ pushed: false, remoteSha: commit });
  }
  if (before.value !== null) {
    return Err(
      MakeError("domain_outcome", "CANDIDATE_BRANCH_CONFLICT", "Remote candidate branch holds a different commit", {
        branchRef,
        remoteSha: before.value,
        commit,
      }),
    );
  }
  const pushed = await RunGit(repoDir, ["push", "--porcelain", "--end-of-options", remote.url, `${commit}:${branchRef}`], options.value);
  const after = await ReadRemoteSha(repoDir, remote, branchRef, options.value);
  if (after.ok && after.value === commit) {
    return Ok({ pushed: true, remoteSha: commit });
  }
  if (!pushed.ok && after.ok && after.value === null) {
    return Err(MakeError("recoverable_external", "CANDIDATE_PUSH_FAILED", "Candidate branch push failed", pushed.error.details));
  }
  return Err(MakeError("unknown_external", "CANDIDATE_PUSH_UNCONFIRMED", "Remote branch state could not be confirmed after push", { branchRef }));
}

async function FindOpenPullRequest(client: GitHubClient, remote: CandidateRemote, branch: string): Promise<Result<GitHubPullRequestSummary | null>> {
  const listed = await client.ListPullRequests(remote.owner, remote.repo, { state: "open", head: `${remote.owner}:${branch}`, perPage: 10 });
  if (!listed.ok) {
    return listed;
  }
  const matching = listed.value.pullRequests.filter((pr) => pr.headRef === branch);
  if (matching.length > 1) {
    return Err(MakeError("integrity_failure", "DUPLICATE_CANDIDATE_PULL_REQUESTS", `More than one open pull request uses ${branch}`));
  }
  return Ok(matching[0] ?? null);
}

function CheckHead(pr: GitHubPullRequestSummary, expectedHeadSha: string): Result<GitHubPullRequestSummary> {
  if (pr.headSha !== expectedHeadSha) {
    return Err(
      MakeError("domain_outcome", "CANDIDATE_PR_HEAD_MISMATCH", "Pull request head is not the candidate commit", {
        pullNumber: pr.number,
        headSha: pr.headSha,
        expectedHeadSha,
      }),
    );
  }
  return Ok(pr);
}

function ValidateText(title: string, body: string): Result<void> {
  if (title.trim().length === 0 || title.length > MAX_TEXT_LENGTH || body.length > MAX_TEXT_LENGTH) {
    return Err(MakeError("invalid_input", "INVALID_PULL_REQUEST_TEXT", "Pull request title or body is empty or too long"));
  }
  return Ok(undefined);
}

export async function EnsureDraftPullRequest(client: GitHubClient, remote: CandidateRemote, input: EnsureDraftInput): Promise<Result<DraftOutcome>> {
  const valid = ValidateRemote(remote);
  if (!valid.ok) {
    return valid;
  }
  const text = ValidateText(input.title, input.body);
  if (!text.ok) {
    return text;
  }
  if (!BRANCH_PATTERN.test(input.branch) || !COMMIT_PATTERN.test(input.expectedHeadSha)) {
    return Err(MakeError("invalid_input", "INVALID_DRAFT_REQUEST", "Draft request needs a candidate branch and a full commit SHA"));
  }
  const existing = await FindOpenPullRequest(client, remote, input.branch);
  if (!existing.ok) {
    return existing;
  }
  if (existing.value !== null) {
    const checked = CheckHead(existing.value, input.expectedHeadSha);
    return checked.ok ? Ok({ pullRequest: checked.value, created: false }) : checked;
  }
  const created = await client.CreateDraftPullRequest(remote.owner, remote.repo, {
    title: input.title,
    head: input.branch,
    base: remote.baseBranch,
    body: input.body,
  });
  if (!created.ok) {
    if (created.error.category !== "unknown_external" && created.error.category !== "recoverable_external") {
      return created;
    }
    const reconciled = await FindOpenPullRequest(client, remote, input.branch);
    if (reconciled.ok && reconciled.value !== null) {
      const checked = CheckHead(reconciled.value, input.expectedHeadSha);
      return checked.ok ? Ok({ pullRequest: checked.value, created: true }) : checked;
    }
    return Err(MakeError("unknown_external", "DRAFT_CREATION_UNCONFIRMED", "Draft pull request creation could not be confirmed", created.error.details));
  }
  if (!created.value.draft) {
    return Err(MakeError("integrity_failure", "DRAFT_NOT_CREATED", "GitHub created the pull request as ready for review", { pullNumber: created.value.number }));
  }
  const checked = CheckHead(created.value, input.expectedHeadSha);
  return checked.ok ? Ok({ pullRequest: checked.value, created: true }) : checked;
}

export function CheckPromotionAllowed(change: ChangeRecord, pr: GitHubPullRequestSummary): Result<void> {
  if (change.status !== "review_ready" || change.candidate === null) {
    return Err(MakeError("domain_outcome", "PROMOTION_NOT_ALLOWED", `Change ${change.changeId} is ${change.status}, not review_ready`));
  }
  if (pr.state !== "open" || pr.headSha !== change.candidate.commit) {
    return Err(MakeError("domain_outcome", "PROMOTION_NOT_ALLOWED", "Pull request is closed or its head is not the reviewed candidate commit"));
  }
  return Ok(undefined);
}

export function BuildDraftDescription(change: ChangeRecord): string {
  return [
    `Draft validation pull request for Rainbase change \`${change.changeId}\`.`,
    "",
    "This pull request exists only so the candidate commit can be analysed. It is not ready for review and must not be merged while validation is pending.",
    "",
    `Candidate commit: ${change.candidate?.commit ?? "pending"}`,
    "",
  ].join("\n");
}

export function BuildReviewDescription(change: ChangeRecord, evidence: ReviewEvidence): string {
  const candidate = change.candidate;
  const checks = change.requiredChecks.map((kind) => {
    const latest = [...change.checkResults].reverse().find((result) => result.kind === kind && result.candidateCommit === candidate?.commit);
    return `- ${kind}: ${latest?.outcome ?? "missing"} (evidence ${latest?.evidenceArtifactIds.join(", ") ?? "none"})`;
  });
  return [
    `Rainbase change \`${change.changeId}\` for finding \`${change.findingId}\`.`,
    "",
    "Intended effect:",
    change.intendedEffect,
    "",
    `Base commit: ${candidate?.baseCommit ?? "unknown"}`,
    `Candidate commit: ${candidate?.commit ?? "unknown"}`,
    `Diff digest: ${candidate?.diffDigest ?? "unknown"}`,
    "Changed paths:",
    ...(candidate?.changedPaths.map((path) => `- ${path.kind} ${path.path}`) ?? []),
    "",
    "Required checks for the exact candidate commit:",
    ...checks,
    "",
    `SonarQube issue: ${evidence.sonarIssueKey ?? "none"}`,
    `SonarQube analysis: ${evidence.analysisId ?? "none"}`,
    `Test evidence digest: ${evidence.testArtifactDigest ?? "none"}`,
    "",
    "Independent review summary:",
    evidence.reviewSummary,
    "",
    "Passing these checks makes the change eligible for human review only. Merging is a human decision; Rainbase never merges.",
    "",
  ].join("\n");
}

export async function PromoteToReadyForReview(
  client: GitHubClient,
  remote: CandidateRemote,
  input: { readonly branch: string; readonly expectedHeadSha: string; readonly title: string; readonly body: string },
): Promise<Result<GitHubPullRequestSummary>> {
  const text = ValidateText(input.title, input.body);
  if (!text.ok) {
    return text;
  }
  const current = await FindOpenPullRequest(client, remote, input.branch);
  if (!current.ok) {
    return current;
  }
  if (current.value === null) {
    return Err(MakeError("domain_outcome", "CANDIDATE_PR_MISSING", `No open pull request for ${input.branch}`));
  }
  const checked = CheckHead(current.value, input.expectedHeadSha);
  if (!checked.ok) {
    return checked;
  }
  const updated = await client.UpdatePullRequestText(remote.owner, remote.repo, checked.value.number, { title: input.title, body: input.body });
  if (!updated.ok) {
    return updated;
  }
  if (!checked.value.draft) {
    return Ok(updated.value);
  }
  const ready = await client.MarkReadyForReview(checked.value.nodeId);
  if (!ready.ok) {
    return ready;
  }
  if (ready.value.draft) {
    return Err(MakeError("unknown_external", "READY_FOR_REVIEW_UNCONFIRMED", "GitHub still reports the pull request as a draft"));
  }
  return Ok({ ...updated.value, draft: false });
}

const PushArgsSchema = z.strictObject({ changeId: z.string().min(1), branchRef: z.string().min(1), commit: z.string().regex(COMMIT_PATTERN) });
const DraftArgsSchema = z.strictObject({
  changeId: z.string().min(1),
  branch: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  expectedHeadSha: z.string().regex(COMMIT_PATTERN),
});

const PUBLISHABLE_STATUSES: ReadonlySet<ChangeStatus> = new Set(["validating", "review_ready"]);
const PROMOTABLE_STATUSES: ReadonlySet<ChangeStatus> = new Set(["review_ready"]);

function AuthorizeCandidateOperation(
  mission: Mission,
  actor: Actor,
  changeId: string,
  commit: string,
  branchRef: string,
  statuses: ReadonlySet<ChangeStatus>,
): Result<void> {
  if (actor.role !== "coordinator") {
    return Err(MakeError("authorization_violation", "COORDINATOR_REQUIRED", "Only the Rainbase coordinator can publish candidates"));
  }
  const change = mission.changes[changeId];
  if (change === undefined || !statuses.has(change.status) || change.candidate === null) {
    return Err(
      MakeError("authorization_violation", "CHANGE_NOT_PUBLISHABLE", `Change ${changeId} is not in a state that allows this operation`, {
        status: change?.status ?? "missing",
      }),
    );
  }
  if (change.candidate.commit !== commit || CandidateBranchRef(change.changeId) !== branchRef) {
    return Err(MakeError("authorization_violation", "CANDIDATE_MISMATCH", "Operation targets a commit or branch other than the change's candidate"));
  }
  return Ok(undefined);
}

function AuthorizeBranchArgs(mission: Mission, args: CanonicalValue, actor: Actor, statuses: ReadonlySet<ChangeStatus>): Result<void> {
  const parsed = DraftArgsSchema.safeParse(args);
  if (!parsed.success) {
    return Err(MakeError("invalid_input", "INVALID_TOOL_ARGUMENTS", "Pull request arguments failed validation"));
  }
  return AuthorizeCandidateOperation(mission, actor, parsed.data.changeId, parsed.data.expectedHeadSha, `${BRANCH_REF_PREFIX}${parsed.data.branch}`, statuses);
}

function Unknown(note: string): ReconcileOutcome {
  return { status: "unknown", note };
}

export async function ReconcilePush(repoDir: string, remote: CandidateRemote, branchRef: string, commit: string): Promise<ReconcileOutcome> {
  const options = RemoteGitOptions(remote);
  if (!options.ok) {
    return Unknown(options.error.message);
  }
  const observed = await ReadRemoteSha(repoDir, remote, branchRef, options.value);
  if (!observed.ok) {
    return Unknown(`Remote branch could not be read: ${observed.error.message}`);
  }
  if (observed.value === commit) {
    return { status: "reconciled", receiptDigest: SHA256Hex(`${branchRef}@${commit}`), note: "Remote branch holds the candidate commit" };
  }
  return { status: "failed", note: observed.value === null ? "Remote branch does not exist" : "Remote branch holds a different commit" };
}

async function ReconcilePullRequest(
  client: GitHubClient,
  remote: CandidateRemote,
  branch: string,
  expectedHeadSha: string,
  wantDraft: boolean | null,
): Promise<ReconcileOutcome> {
  const found = await FindOpenPullRequest(client, remote, branch);
  if (!found.ok) {
    return Unknown(`Pull requests could not be listed: ${found.error.message}`);
  }
  if (found.value === null) {
    return { status: "failed", note: "No open pull request exists for the candidate branch" };
  }
  if (found.value.headSha !== expectedHeadSha) {
    return Unknown("The open pull request's head is not the candidate commit");
  }
  if (wantDraft !== null && found.value.draft !== wantDraft) {
    return { status: "failed", note: wantDraft ? "Pull request is not a draft" : "Pull request is still a draft" };
  }
  return {
    status: "reconciled",
    receiptDigest: SHA256Hex(`${remote.owner}/${remote.repo}#${String(found.value.number)}@${found.value.headSha}:${String(found.value.draft)}`),
    note: `Pull request #${String(found.value.number)} matches the requested state`,
  };
}

function BranchInput(args: z.infer<typeof DraftArgsSchema>): EnsureDraftInput {
  return { branch: args.branch, title: args.title, body: args.body, expectedHeadSha: args.expectedHeadSha };
}

function ToHandlerOutcome<T>(result: Result<T>): ToolHandlerOutcome<T> {
  if (result.ok) {
    return { status: "succeeded", output: result.value };
  }
  if (result.error.category === "unknown_external") {
    return { status: "ambiguous", reason: result.error.message };
  }
  return { status: "failed", reason: `${result.error.code}: ${result.error.message}`, retrySafe: true };
}

export function CandidatePullRequestTools(
  repoDir: string,
  remote: CandidateRemote,
  client: GitHubClient,
): readonly ToolRegistration[] {
  const push: ToolRegistration<PushOutcome> = {
    name: "github_push_candidate_branch",
    version: "1",
    capability: "create_pull_request",
    externalSystem: "github",
    mutatesExternalState: true,
    reappliesSafely: true,
    requiresApproval: false,
    timeoutMs: REMOTE_TIMEOUT_MS * 3,
    Authorize: (mission: Mission, args: CanonicalValue, actor: Actor) => {
      const parsed = PushArgsSchema.safeParse(args);
      if (!parsed.success) {
        return Err(MakeError("invalid_input", "INVALID_TOOL_ARGUMENTS", "Push arguments failed validation"));
      }
      return AuthorizeCandidateOperation(mission, actor, parsed.data.changeId, parsed.data.commit, parsed.data.branchRef, PUBLISHABLE_STATUSES);
    },
    Reconcile: async (args: CanonicalValue) => {
      const parsed = PushArgsSchema.safeParse(args);
      return parsed.success ? ReconcilePush(repoDir, remote, parsed.data.branchRef, parsed.data.commit) : Unknown("Recorded push arguments are invalid");
    },
    Execute: async (args: CanonicalValue) => {
      const parsed = PushArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { status: "failed", reason: "Push arguments failed validation", retrySafe: true };
      }
      return ToHandlerOutcome(await PushCandidateBranch(repoDir, remote, parsed.data.branchRef, parsed.data.commit));
    },
  };
  const draft: ToolRegistration<DraftOutcome> = {
    name: "github_ensure_draft_pull_request",
    version: "1",
    capability: "create_pull_request",
    externalSystem: "github",
    mutatesExternalState: true,
    reappliesSafely: true,
    requiresApproval: false,
    Authorize: (mission: Mission, args: CanonicalValue, actor: Actor) => AuthorizeBranchArgs(mission, args, actor, PUBLISHABLE_STATUSES),
    Reconcile: async (args: CanonicalValue) => {
      const parsed = DraftArgsSchema.safeParse(args);
      return parsed.success
        ? ReconcilePullRequest(client, remote, parsed.data.branch, parsed.data.expectedHeadSha, null)
        : Unknown("Recorded draft arguments are invalid");
    },
    Execute: async (args: CanonicalValue) => {
      const parsed = DraftArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { status: "failed", reason: "Draft arguments failed validation", retrySafe: true };
      }
      return ToHandlerOutcome(await EnsureDraftPullRequest(client, remote, BranchInput(parsed.data)));
    },
  };
  const ready: ToolRegistration<GitHubPullRequestSummary> = {
    name: "github_mark_ready_for_review",
    version: "1",
    capability: "create_pull_request",
    externalSystem: "github",
    mutatesExternalState: true,
    reappliesSafely: true,
    requiresApproval: false,
    Authorize: (mission: Mission, args: CanonicalValue, actor: Actor) => AuthorizeBranchArgs(mission, args, actor, PROMOTABLE_STATUSES),
    Reconcile: async (args: CanonicalValue) => {
      const parsed = DraftArgsSchema.safeParse(args);
      return parsed.success
        ? ReconcilePullRequest(client, remote, parsed.data.branch, parsed.data.expectedHeadSha, false)
        : Unknown("Recorded ready-for-review arguments are invalid");
    },
    Execute: async (args: CanonicalValue) => {
      const parsed = DraftArgsSchema.safeParse(args);
      if (!parsed.success) {
        return { status: "failed", reason: "Ready-for-review arguments failed validation", retrySafe: true };
      }
      return ToHandlerOutcome(await PromoteToReadyForReview(client, remote, BranchInput(parsed.data)));
    },
  };
  return [push, draft, ready];
}
