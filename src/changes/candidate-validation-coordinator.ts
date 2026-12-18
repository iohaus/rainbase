import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MissionCoordinator } from "../coordinator/mission-coordinator.ts";
import {
  AsArtifactId,
  Err,
  EvaluateRepositoryAction,
  LatestCheckResult,
  MakeError,
  Ok,
  ActivePolicy,
  type Actor,
  type ArtifactId,
  type AttemptId,
  type CanonicalValue,
  type ChangeCheckKind,
  type ChangeId,
  type ChangeRecord,
  type Mission,
  type MissionId,
  type RepositoryAction,
  type Result,
  type TaskId,
} from "../state/index.ts";
import type { TaskToolPolicy, ToolGateway } from "../tools/gateway/index.ts";
import {
  BranchNameFromRef,
  BuildDraftDescription,
  BuildReviewDescription,
  type CandidateRemote,
  type DraftOutcome,
} from "../tools/github/index.ts";
import { CandidateBranchRef } from "../tools/git/index.ts";
import { BuildCandidateCommit, type CommitIdentity } from "./candidate-commit-builder.ts";
import type { TirionRunOutput } from "../tools/tirion/index.ts";
import type { CandidateCheck, CandidateCheckContext, CandidateCheckReport } from "./candidate-checks.ts";
import {
  CheckoutValidationWorktree,
  PrepareCandidateWorkspace,
  RemoveCandidateWorkspace,
  RemoveValidationWorktree,
} from "./candidate-workspace.ts";

export interface CandidateValidationDependencies {
  readonly coordinator: MissionCoordinator;
  readonly gateway: ToolGateway;
  readonly repoDir: string;
  readonly remote: CandidateRemote | null;
  readonly identity: CommitIdentity;
  readonly scratchParentDir: string;
  readonly checks: readonly CandidateCheck[];
  readonly actor: Actor;
}

export interface ChangeRunInput {
  readonly missionId: MissionId;
  readonly changeId: ChangeId;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly findingSummary: string;
  readonly toolPolicy: Omit<TaskToolPolicy, "workspaceRoot" | "allowedWritePaths">;
}

export interface ReviewContext {
  readonly sonarIssueKey: string | null;
  readonly reviewSummary: string;
}

export interface PullRequestState {
  readonly number: number;
  readonly url: string;
  readonly readyForReview: boolean;
}

export type ChangeRunOutcome =
  | { readonly kind: "worker_failed"; readonly reason: string }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unresolved"; readonly reasons: readonly string[] }
  | {
      readonly kind: "review_ready";
      readonly candidateCommit: string;
      readonly pullRequest: PullRequestState | null;
      readonly pullRequestProblem: string | null;
    };

const DIFF_MEDIA_TYPE = "text/x-diff";
const EVIDENCE_MEDIA_TYPE = "application/json";
const ARTIFACT_SUFFIX_LENGTH = 12;

function NewArtifactId(changeId: ChangeId, label: string): ArtifactId {
  return AsArtifactId(`${changeId}:${label}:${randomUUID().replace(/-/g, "").slice(0, ARTIFACT_SUFFIX_LENGTH)}`);
}

export class CandidateValidationCoordinator {
  private readonly deps: CandidateValidationDependencies;

  constructor(deps: CandidateValidationDependencies) {
    this.deps = deps;
  }

  private LoadChange(missionId: MissionId, changeId: ChangeId): Result<{ readonly mission: Mission; readonly change: ChangeRecord }> {
    const mission = this.deps.coordinator.InspectMission(missionId);
    if (!mission.ok) {
      return mission;
    }
    const change = mission.value.changes[changeId];
    if (change === undefined) {
      return Err(MakeError("invalid_input", "UNKNOWN_CHANGE", `Change ${changeId} does not exist`));
    }
    return Ok({ mission: mission.value, change });
  }

  private Publish(input: ChangeRunInput, label: string, bytes: Uint8Array, mediaType: string): Result<ArtifactId> {
    const artifactId = NewArtifactId(input.changeId, label);
    const published = this.deps.coordinator.PublishAndFinalizeArtifact(input.missionId, artifactId, input.attemptId, bytes, mediaType, this.deps.actor);
    return published.ok ? Ok(artifactId) : published;
  }

  async RunAuthorizedChange(input: ChangeRunInput, review: ReviewContext): Promise<Result<ChangeRunOutcome>> {
    const loaded = this.LoadChange(input.missionId, input.changeId);
    if (!loaded.ok) {
      return loaded;
    }
    const snapshot = loaded.value.mission.snapshots[loaded.value.change.snapshotId];
    if (snapshot === undefined) {
      return Err(MakeError("invariant_violation", "MISSING_SNAPSHOT", "Change snapshot is missing"));
    }
    const change = loaded.value.change;
    const resuming = change.status === "executing" && change.candidate === null;
    if (!resuming) {
      const started = this.deps.coordinator.BeginCodeChangeExecution(input.missionId, input.changeId, this.deps.actor);
      if (!started.ok) {
        return started;
      }
    }
    const workspace = await PrepareCandidateWorkspace(this.deps.repoDir, snapshot.commit, this.deps.scratchParentDir);
    if (!workspace.ok) {
      return workspace;
    }
    try {
      this.deps.gateway.SetTaskPolicy(input.missionId, input.taskId, {
        ...input.toolPolicy,
        workspaceRoot: workspace.value.candidateTreeDir,
        allowedWritePaths: change.permittedPaths,
      });
      const taskArgs: CanonicalValue = {
        changeId: change.changeId,
        baseCommit: snapshot.commit,
        inputDigest: snapshot.treeDigest,
        permittedPaths: [...change.permittedPaths],
        intendedEffect: change.intendedEffect,
        acceptanceCriteria: change.acceptanceCriteria,
        findingSummary: input.findingSummary,
      };
      const worker = await this.deps.gateway.Invoke<TirionRunOutput>({
        missionId: input.missionId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        actor: this.deps.actor,
        toolName: "tirion_edit",
        args: taskArgs,
        writePaths: change.permittedPaths,
      });
      if (!worker.ok) {
        return Ok({ kind: "worker_failed", reason: `${worker.error.code}: ${worker.error.message}` });
      }
      const workerOutput = this.Publish(
        input,
        "tirion-output",
        Buffer.from(JSON.stringify({ operationId: worker.value.operationId, ...worker.value.output }), "utf8"),
        EVIDENCE_MEDIA_TYPE,
      );
      if (!workerOutput.ok) {
        return workerOutput;
      }

      const built = await BuildCandidateCommit({
        repoDir: this.deps.repoDir,
        workspace: workspace.value,
        change: { ...change, status: "executing" },
        expectedBaseCommit: snapshot.commit,
        identity: this.deps.identity,
      });
      if (!built.ok) {
        return built;
      }
      if (built.value.kind === "refused") {
        const reason = `Candidate refused: ${built.value.violations.map((violation) => `${violation.code}${violation.path.length > 0 ? ` ${violation.path}` : ""}`).join(", ")}`;
        const rejected = this.deps.coordinator.RejectCodeChange(input.missionId, input.changeId, reason, this.deps.actor);
        return rejected.ok ? Ok({ kind: "rejected", reason }) : rejected;
      }
      const candidate = built.value.candidate;
      const diffArtifact = this.Publish(input, "diff", candidate.patch, DIFF_MEDIA_TYPE);
      if (!diffArtifact.ok) {
        return diffArtifact;
      }
      const recorded = this.deps.coordinator.RecordCandidateCommit(
        input.missionId,
        input.changeId,
        {
          commit: candidate.commit,
          baseCommit: candidate.baseCommit,
          changedPaths: candidate.changedPaths,
          diffDigest: candidate.patchDigest,
          diffArtifactId: diffArtifact.value,
        },
        this.deps.actor,
      );
      if (!recorded.ok) {
        return recorded;
      }
    } finally {
      RemoveCandidateWorkspace(workspace.value);
    }
    return this.ValidateCandidate(input, review);
  }

  private RepositoryActionAllowed(missionId: MissionId, action: RepositoryAction): Result<void> {
    const mission = this.deps.coordinator.InspectMission(missionId);
    if (!mission.ok) {
      return mission;
    }
    const decision = EvaluateRepositoryAction(ActivePolicy(mission.value)?.remediation, action);
    if (decision.kind !== "automatic") {
      return Err(
        MakeError("authorization_violation", "REPOSITORY_ACTION_NOT_PREAUTHORIZED", `Mission policy does not pre-authorize ${action}`, {
          decision: decision.kind,
        }),
      );
    }
    return Ok(undefined);
  }

  private async EnsureDraft(input: ChangeRunInput, change: ChangeRecord, commit: string): Promise<Result<DraftOutcome>> {
    if (this.deps.remote === null) {
      return Err(MakeError("invalid_input", "NO_CANDIDATE_REMOTE", "No candidate remote is configured"));
    }
    for (const action of ["push_candidate_branch", "open_draft_pull_request"] as const) {
      const allowed = this.RepositoryActionAllowed(input.missionId, action);
      if (!allowed.ok) {
        return allowed;
      }
    }
    const branchRef = CandidateBranchRef(change.changeId);
    const branch = BranchNameFromRef(branchRef);
    if (!branch.ok) {
      return branch;
    }
    const pushed = await this.deps.gateway.Invoke({
      missionId: input.missionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      actor: this.deps.actor,
      toolName: "github_push_candidate_branch",
      args: { changeId: change.changeId, branchRef, commit },
    });
    if (!pushed.ok) {
      return pushed;
    }
    const draft = await this.deps.gateway.Invoke<DraftOutcome>({
      missionId: input.missionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      actor: this.deps.actor,
      toolName: "github_ensure_draft_pull_request",
      args: { changeId: change.changeId, branch: branch.value, title: `Rainbase candidate for ${change.changeId}`, body: BuildDraftDescription(change), expectedHeadSha: commit },
    });
    return draft.ok ? Ok(draft.value.output) : draft;
  }

  private RecordReport(input: ChangeRunInput, commit: string, kind: ChangeCheckKind, report: CandidateCheckReport): Result<void> {
    const evidence = this.Publish(input, `check-${kind}`, report.evidence, EVIDENCE_MEDIA_TYPE);
    if (!evidence.ok) {
      return evidence;
    }
    const recorded = this.deps.coordinator.RecordChangeCheckResult(
      input.missionId,
      input.changeId,
      { kind, candidateCommit: commit, outcome: report.outcome, evidenceArtifactIds: [evidence.value], summary: report.summary },
      this.deps.actor,
    );
    return recorded.ok ? Ok(undefined) : recorded;
  }

  private async RunCheck(
    check: CandidateCheck | undefined,
    kind: ChangeCheckKind,
    context: CandidateCheckContext,
    draftProblem: string | null,
  ): Promise<CandidateCheckReport> {
    const unknown = (summary: string, reason: string): CandidateCheckReport => ({
      outcome: "unknown",
      summary,
      evidence: Buffer.from(JSON.stringify({ candidateCommit: context.candidateCommit, kind, reason }), "utf8"),
    });
    if (check === undefined) {
      return unknown(`No ${kind} check is configured, so the requirement cannot be established`, "no_check_configured");
    }
    if (check.needsPullRequest && context.pullRequestNumber === null) {
      return unknown(`${kind} needs a draft validation pull request: ${draftProblem ?? "none available"}`, "missing_pull_request");
    }
    return check.Run(context);
  }

  async ValidateCandidate(input: ChangeRunInput, review: ReviewContext): Promise<Result<ChangeRunOutcome>> {
    const loaded = this.LoadChange(input.missionId, input.changeId);
    if (!loaded.ok) {
      return loaded;
    }
    const change = loaded.value.change;
    if (change.status !== "validating" || change.candidate === null) {
      return Err(MakeError("domain_outcome", "CHANGE_NOT_VALIDATING", `Change ${change.changeId} is ${change.status}`));
    }
    const commit = change.candidate.commit;
    const checksByKind = new Map(this.deps.checks.map((check) => [check.kind, check]));
    let draft: DraftOutcome | null = null;
    let draftProblem: string | null = null;
    if (change.requiredChecks.some((kind) => checksByKind.get(kind)?.needsPullRequest === true)) {
      const ensured = await this.EnsureDraft(input, change, commit);
      if (ensured.ok) {
        draft = ensured.value;
      } else {
        draftProblem = `${ensured.error.code}: ${ensured.error.message}`;
      }
    }

    const worktreeDir = join(this.deps.scratchParentDir, `rainbase-validate-${randomUUID()}`);
    const worktree = await CheckoutValidationWorktree(this.deps.repoDir, commit, worktreeDir);
    if (!worktree.ok) {
      return worktree;
    }
    try {
      for (const kind of change.requiredChecks) {
        const check = checksByKind.get(kind);
        const report = await this.RunCheck(check, kind, {
          change,
          candidateCommit: commit,
          worktreeDir: worktree.value.dir,
          pullRequestNumber: draft?.pullRequest.number ?? null,
        }, draftProblem);
        const recorded = this.RecordReport(input, commit, kind, report);
        if (!recorded.ok) {
          return recorded;
        }
      }
    } finally {
      await RemoveValidationWorktree(worktree.value);
    }

    const refreshed = this.LoadChange(input.missionId, input.changeId);
    if (!refreshed.ok) {
      return refreshed;
    }
    const latest = change.requiredChecks.map((kind) => ({ kind, result: LatestCheckResult(refreshed.value.change, kind) }));
    const failed = latest.filter((entry) => entry.result?.outcome === "fail");
    if (failed.length > 0) {
      const reason = `Required checks failed for ${commit}: ${failed.map((entry) => `${entry.kind} (${entry.result?.summary ?? ""})`).join("; ")}`;
      const rejected = this.deps.coordinator.RejectCodeChange(input.missionId, input.changeId, reason, this.deps.actor);
      return rejected.ok ? Ok({ kind: "rejected", reason }) : rejected;
    }
    const unresolved = latest.filter((entry) => entry.result?.outcome !== "pass").map((entry) => `${entry.kind}: ${entry.result?.summary ?? "missing"}`);
    if (unresolved.length > 0) {
      return Ok({ kind: "unresolved", reasons: draftProblem === null ? unresolved : [...unresolved, `pull request: ${draftProblem}`] });
    }
    const ready = this.deps.coordinator.MarkChangeReviewReady(input.missionId, input.changeId, this.deps.actor);
    if (!ready.ok) {
      return ready;
    }
    return this.PromoteReviewReadyChange(input, review);
  }

  async PromoteReviewReadyChange(input: ChangeRunInput, review: ReviewContext): Promise<Result<ChangeRunOutcome>> {
    const loaded = this.LoadChange(input.missionId, input.changeId);
    if (!loaded.ok) {
      return loaded;
    }
    const change = loaded.value.change;
    if (change.status !== "review_ready" || change.candidate === null) {
      return Err(MakeError("domain_outcome", "CHANGE_NOT_REVIEW_READY", `Change ${change.changeId} is ${change.status}`));
    }
    const commit = change.candidate.commit;
    const outcome = (pullRequest: PullRequestState | null, pullRequestProblem: string | null): Result<ChangeRunOutcome> =>
      Ok({ kind: "review_ready", candidateCommit: commit, pullRequest, pullRequestProblem });
    if (this.deps.remote === null) {
      return outcome(null, null);
    }
    const allowed = this.RepositoryActionAllowed(input.missionId, "mark_pull_request_ready");
    if (!allowed.ok) {
      return outcome(null, `${allowed.error.code}: ${allowed.error.message}`);
    }
    const draft = await this.EnsureDraft(input, change, commit);
    if (!draft.ok) {
      return outcome(null, `${draft.error.code}: ${draft.error.message}`);
    }
    const testEvidence = LatestCheckResult(change, "build_and_tests")?.evidenceArtifactIds[0];
    const sonarResult = LatestCheckResult(change, "sonarqube_quality_gate");
    const branch = BranchNameFromRef(CandidateBranchRef(change.changeId));
    if (!branch.ok) {
      return branch;
    }
    const body = BuildReviewDescription(change, {
      sonarIssueKey: review.sonarIssueKey,
      analysisId: sonarResult === null ? null : this.ReferenceOf(loaded.value.mission, sonarResult.evidenceArtifactIds[0]),
      testArtifactDigest: testEvidence === undefined ? null : (loaded.value.mission.artifacts[testEvidence]?.digest ?? null),
      reviewSummary: review.reviewSummary,
    });
    const promoted = await this.deps.gateway.Invoke<{ readonly number: number; readonly htmlUrl: string; readonly draft: boolean }>({
      missionId: input.missionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      actor: this.deps.actor,
      toolName: "github_mark_ready_for_review",
      args: { changeId: change.changeId, branch: branch.value, title: `Rainbase candidate for ${change.changeId}`, body, expectedHeadSha: commit },
    });
    if (!promoted.ok) {
      return outcome(
        { number: draft.value.pullRequest.number, url: draft.value.pullRequest.htmlUrl, readyForReview: false },
        `${promoted.error.code}: ${promoted.error.message}`,
      );
    }
    return outcome({ number: promoted.value.output.number, url: promoted.value.output.htmlUrl, readyForReview: !promoted.value.output.draft }, null);
  }

  private ReferenceOf(mission: Mission, artifactId: ArtifactId | undefined): string | null {
    if (artifactId === undefined || mission.artifacts[artifactId] === undefined) {
      return null;
    }
    const bytes = this.deps.coordinator.ReadArtifactBytes(mission.artifacts[artifactId].digest);
    if (!bytes.ok) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.from(bytes.value).toString("utf8"));
      if (typeof parsed === "object" && parsed !== null && "analysisId" in parsed && typeof parsed.analysisId === "string") {
        return parsed.analysisId;
      }
      return null;
    } catch {
      return null;
    }
  }
}
