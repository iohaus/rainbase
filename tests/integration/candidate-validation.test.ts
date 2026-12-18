import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import {
  CandidateValidationCoordinator,
  type CandidateCheck,
  type CandidateCheckContext,
  type CandidateCheckReport,
  type ChangeRunInput,
} from "../../src/changes/index.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AsArtifactId,
  AsMissionRevisionId,
  AsProcessIncarnationId,
  AsWorkerId,
  SHA256Hex,
  ValidateMissionConsistency,
  type CanonicalValue,
  type ChangeCheckKind,
  type CheckOutcome,
  type Clock,
  type ClockReading,
  type RemediationEnvelope,
} from "../../src/state/index.ts";
import { ToolGateway } from "../../src/tools/gateway/index.ts";
import { CandidatePullRequestTools } from "../../src/tools/github/index.ts";
import { AuthorizeTirionTask } from "../../src/tools/tirion/index.ts";
import { AGENT, ATTEMPT_ID, CHANGE_ID, COORDINATOR, FINDING_ID, HUMAN, LOW_RISK_ENVELOPE, MISSION_ID, MakeMissionInput, MakeProposal, SNAPSHOT_ID, TASK_ID } from "../support/change-fixtures.ts";
import { FakeGitHub } from "../support/fake-github.ts";

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" };
const tempDirs: string[] = [];
const ledgers: MissionLedger[] = [];

afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.Close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function Git(dir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
}

function TestClock(): Clock {
  let tick = 0;
  const processIncarnation = AsProcessIncarnationId("proc-validation");
  return {
    clockSource: "test.monotonic",
    processIncarnation,
    Read(): ClockReading {
      tick += 1;
      return { monotonicMs: tick, wallClockUtc: "2026-12-18T12:00:00.000Z", clockSource: "test.monotonic", processIncarnation };
    },
  };
}

class ScriptedCheck implements CandidateCheck {
  readonly kind: ChangeCheckKind;
  readonly needsPullRequest: boolean;
  readonly seen: CandidateCheckContext[] = [];
  readonly draftStateWhenRun: (boolean | null)[] = [];
  private readonly outcomes: CheckOutcome[];
  private readonly github: FakeGitHub;

  constructor(kind: ChangeCheckKind, needsPullRequest: boolean, outcomes: readonly CheckOutcome[], github: FakeGitHub) {
    this.kind = kind;
    this.needsPullRequest = needsPullRequest;
    this.outcomes = [...outcomes];
    this.github = github;
  }

  Run(context: CandidateCheckContext): Promise<CandidateCheckReport> {
    this.seen.push(context);
    this.draftStateWhenRun.push(this.github.pulls[0]?.draft ?? null);
    const outcome = this.outcomes.shift() ?? "unknown";
    return Promise.resolve({
      outcome,
      summary: `${this.kind} ${outcome}`,
      evidence: Buffer.from(JSON.stringify({ kind: this.kind, outcome, candidateCommit: context.candidateCommit, analysisId: "AYx-analysis-1" })),
    });
  }
}

interface Scenario {
  readonly envelope?: RemediationEnvelope;
  readonly failingWorkerRuns?: number;
  readonly edit: (candidateTreeDir: string) => void;
  readonly testOutcomes: readonly CheckOutcome[];
  readonly gateOutcomes: readonly CheckOutcome[];
}

function Setup(scenario: Scenario) {
  const root = mkdtempSync(join(tmpdir(), "rainbase-validation-"));
  tempDirs.push(root);
  const repoDir = join(root, "repo");
  const bareDir = join(root, "remote.git");
  mkdirSync(join(repoDir, "src/lib"), { recursive: true });
  Git(root, ["init", "-q", "--bare", "-b", "main", bareDir]);
  Git(repoDir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repoDir, "src/lib/format.ts"), "export const unused = 1;\nexport const value = 2;\n");
  writeFileSync(join(repoDir, "package.json"), "{}\n");
  Git(repoDir, ["add", "-A"]);
  Git(repoDir, ["commit", "-q", "-m", "base"]);
  Git(repoDir, ["push", "-q", bareDir, "main"]);
  const base = Git(repoDir, ["rev-parse", "HEAD"]);

  const opened = MissionLedger.Open(join(root, "rainbase.sqlite"));
  if (!opened.ok) throw new Error(opened.error.message);
  ledgers.push(opened.value);
  const clock = TestClock();
  const coordinator = new MissionCoordinator({ ledger: opened.value, artifacts: new ArtifactStore(join(root, "artifacts")), clock });
  const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
    if (!result.ok) throw new Error(result.error?.message ?? "operation failed");
  };
  must(coordinator.CreateMission(MakeMissionInput(scenario.envelope ?? LOW_RISK_ENVELOPE, base), HUMAN));
  must(coordinator.LaunchMission(MISSION_ID, HUMAN));
  must(coordinator.MarkTaskReady(MISSION_ID, TASK_ID, COORDINATOR));
  must(coordinator.BeginTaskAttempt(MISSION_ID, { taskId: TASK_ID, workerId: AsWorkerId("w-1"), attemptId: ATTEMPT_ID, leaseDurationMs: 600_000, inputDigest: SHA256Hex("in") }, COORDINATOR));
  must(coordinator.PublishAndFinalizeArtifact(MISSION_ID, AsArtifactId("x-evidence"), ATTEMPT_ID, Buffer.from("{\"issue\":\"AYx-issue-1\"}"), "application/json", COORDINATOR));
  must(
    coordinator.RecordFinding(
      MISSION_ID,
      {
        findingId: FINDING_ID,
        createdInRevision: AsMissionRevisionId("rev-1"),
        propertyId: null,
        snapshotId: SNAPSHOT_ID,
        evidenceArtifactIds: [AsArtifactId("x-evidence")],
        summary: "Unused export",
        status: "confirmed",
        basis: "SonarQube issue and source read",
        reproductionArtifactId: null,
        outcome: "implementation_defect",
      },
      COORDINATOR,
    ),
  );
  must(coordinator.ProposeCodeChange(MISSION_ID, MakeProposal({ permittedPaths: ["src/lib/format.ts"] }), AGENT));
  must(coordinator.AuthorizeCodeChange(MISSION_ID, { changeId: CHANGE_ID, approvalId: null }, COORDINATOR));

  const github = new FakeGitHub(bareDir);
  const gateway = new ToolGateway(coordinator, clock);
  const editsSeen: string[] = [];
  let failuresLeft = scenario.failingWorkerRuns ?? 0;
  gateway.RegisterTool({
    name: "tirion_edit",
    version: "1",
    capability: "invoke_coding_worker",
    externalSystem: "tirion",
    mutatesExternalState: false,
    requiresApproval: false,
    Authorize: AuthorizeTirionTask,
    Execute(_args, context) {
      editsSeen.push(context.workspaceRoot);
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return Promise.resolve({ status: "failed", reason: "provider unavailable", retrySafe: true });
      }
      scenario.edit(context.workspaceRoot);
      return Promise.resolve({ status: "succeeded", output: { receipt: { exitCode: 0 }, stdout: "", stderr: "" } });
    },
  });
  for (const tool of CandidatePullRequestTools(repoDir, { url: bareDir, owner: "example", repo: "target", baseBranch: "main", tokenEnvName: null }, github.Client())) {
    gateway.RegisterTool(tool);
  }
  const tests = new ScriptedCheck("build_and_tests", false, scenario.testOutcomes, github);
  const gate = new ScriptedCheck("sonarqube_quality_gate", true, scenario.gateOutcomes, github);
  const validation = new CandidateValidationCoordinator({
    coordinator,
    gateway,
    repoDir,
    remote: { url: bareDir, owner: "example", repo: "target", baseBranch: "main", tokenEnvName: null },
    identity: { name: "Rainbase Candidate", email: "candidates@rainbase.invalid" },
    scratchParentDir: join(root, "scratch"),
    checks: [tests, gate],
    actor: COORDINATOR,
  });
  const input: ChangeRunInput = {
    missionId: MISSION_ID,
    changeId: CHANGE_ID,
    taskId: TASK_ID,
    attemptId: ATTEMPT_ID,
    findingSummary: "Unused export in src/lib/format.ts",
    toolPolicy: { allowedCapabilities: ["invoke_coding_worker", "create_pull_request"], allowedReadPaths: [], allowedNetworkOrigins: [], maxToolCalls: 30 },
  };
  const review = { sonarIssueKey: "AYx-issue-1", reviewSummary: "Independent reviewer found the change within scope." };
  const change = () => {
    const mission = coordinator.InspectMission(MISSION_ID);
    if (!mission.ok) throw new Error(mission.error.message);
    return { mission: mission.value, change: mission.value.changes[CHANGE_ID] };
  };
  return { validation, input, review, github, tests, gate, change, bareDir, editsSeen, gateway, coordinator };
}

const FIX = (dir: string): void => {
  writeFileSync(join(dir, "src/lib/format.ts"), "export const value = 2;\n");
};

describe("Candidate validation coordinator", () => {
  it("validates the exact candidate behind a draft and promotes it only after every check passed, without merging", async () => {
    const setup = Setup({ edit: FIX, testOutcomes: ["pass"], gateOutcomes: ["pass"] });
    const outcome = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.value.kind).toBe("review_ready");
    if (outcome.value.kind !== "review_ready") return;
    expect(outcome.value.pullRequest).toEqual({ number: 1, url: "https://github.test/example/target/pull/1", readyForReview: true });

    const { mission, change } = setup.change();
    expect(change?.status).toBe("review_ready");
    expect(change?.candidate?.commit).toBe(outcome.value.candidateCommit);
    expect(setup.gate.seen[0]?.pullRequestNumber).toBe(1);
    expect(setup.gate.draftStateWhenRun).toEqual([true]);
    expect(setup.tests.seen[0]?.candidateCommit).toBe(outcome.value.candidateCommit);
    expect(Git(setup.bareDir, ["rev-parse", `refs/heads/${setup.github.pulls[0]?.head.ref ?? ""}`])).toBe(outcome.value.candidateCommit);
    expect(setup.github.pulls[0]?.body).toContain("SonarQube analysis: AYx-analysis-1");
    expect(setup.github.requests.some((request) => request.path.includes("/merge"))).toBe(false);

    const kinds = mission.events.map((event) => event.kind);
    const order = ["code_change_executing", "candidate_commit_recorded", "change_check_recorded", "code_change_review_ready"].map((kind) => kinds.indexOf(kind));
    expect(order.every((position, index) => position >= 0 && (index === 0 || position > (order[index - 1] ?? 0)))).toBe(true);
    expect(mission.externalOperations[Object.keys(mission.externalOperations)[0] ?? ""]?.status).toBe("reconciled");
    expect(Object.values(mission.externalOperations).every((operation) => operation.status === "reconciled")).toBe(true);
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });

  it("keeps an inconclusive SonarQube result unaccepted, leaves the draft as a draft, and accepts a later pass for the same commit", async () => {
    const setup = Setup({ edit: FIX, testOutcomes: ["pass", "pass"], gateOutcomes: ["unknown", "pass"] });
    const first = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.kind).toBe("unresolved");
    expect(setup.change().change?.status).toBe("validating");
    expect(setup.github.pulls[0]?.draft).toBe(true);

    const retry = await setup.validation.ValidateCandidate(setup.input, setup.review);
    if (!retry.ok) throw new Error(retry.error.message);
    expect(retry.value.kind).toBe("review_ready");
    expect(setup.github.pulls).toHaveLength(1);
    expect(setup.github.pulls[0]?.draft).toBe(false);
  });

  it("rejects the change when a required check fails, without promoting the draft", async () => {
    const setup = Setup({ edit: FIX, testOutcomes: ["fail"], gateOutcomes: ["pass"] });
    const outcome = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    expect(outcome.ok && outcome.value.kind).toBe("rejected");
    expect(setup.change().change?.status).toBe("rejected");
    expect(setup.github.pulls[0]?.draft).toBe(true);
    expect(setup.github.requests.some((request) => request.path === "/graphql")).toBe(false);
  });

  it("rejects worker output outside the permitted paths before any commit, push or pull request", async () => {
    const setup = Setup({
      edit: (dir) => {
        FIX(dir);
        writeFileSync(join(dir, "src/lib/extra.ts"), "export const x = 1;\n");
      },
      testOutcomes: ["pass"],
      gateOutcomes: ["pass"],
    });
    const outcome = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    expect(outcome.ok && outcome.value.kind).toBe("rejected");
    expect(setup.change().change?.candidate).toBeNull();
    expect(setup.github.requests).toHaveLength(0);
    expect(Git(setup.bareDir, ["for-each-ref", "refs/heads/rainbase"])).toBe("");
  });

  it("does not touch GitHub when the mission policy requires approval for pull-request operations", async () => {
    const setup = Setup({ envelope: { ...LOW_RISK_ENVELOPE, pullRequestPolicy: "approval_required" }, edit: FIX, testOutcomes: ["pass"], gateOutcomes: ["pass"] });
    const outcome = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    if (!outcome.ok) throw new Error(outcome.error.message);
    expect(outcome.value.kind).toBe("unresolved");
    if (outcome.value.kind === "unresolved") {
      expect(outcome.value.reasons.join(" ")).toContain("REPOSITORY_ACTION_NOT_PREAUTHORIZED");
    }
    expect(setup.github.requests).toHaveLength(0);
    expect(setup.change().change?.status).toBe("validating");
  });

  it("retries a change whose worker failed from a fresh workspace instead of stranding it", async () => {
    const setup = Setup({ edit: FIX, testOutcomes: ["pass"], gateOutcomes: ["pass"], failingWorkerRuns: 1 });
    const first = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    expect(first.ok && first.value.kind).toBe("worker_failed");
    expect(setup.change().change?.status).toBe("executing");
    const second = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    expect(second.ok && second.value.kind).toBe("review_ready");
    expect(new Set(setup.editsSeen).size).toBe(2);
  });

  it("denies pull-request and worker tools to agents and to changes in the wrong state, through the gateway", async () => {
    const setup = Setup({ edit: FIX, testOutcomes: ["pass"], gateOutcomes: ["unknown"] });
    const outcome = await setup.validation.RunAuthorizedChange(setup.input, setup.review);
    expect(outcome.ok && outcome.value.kind).toBe("unresolved");
    const change = setup.change().change;
    const commit = change?.candidate?.commit ?? "";
    const branch = setup.github.pulls[0]?.head.ref ?? "";
    const invoke = (toolName: string, actor: typeof AGENT, args: CanonicalValue) =>
      setup.gateway.Invoke({ missionId: MISSION_ID, taskId: TASK_ID, attemptId: ATTEMPT_ID, actor, toolName, args });
    const readyArgs = { changeId: CHANGE_ID, branch, title: "t", body: "b", expectedHeadSha: commit };
    const byAgent = await invoke("github_mark_ready_for_review", AGENT, readyArgs);
    expect(!byAgent.ok && byAgent.error.code).toBe("COORDINATOR_REQUIRED");
    const tooEarly = await invoke("github_mark_ready_for_review", COORDINATOR, readyArgs);
    expect(!tooEarly.ok && tooEarly.error.code).toBe("CHANGE_NOT_PUBLISHABLE");
    const otherBranch = await invoke("github_push_candidate_branch", COORDINATOR, { changeId: CHANGE_ID, branchRef: "refs/heads/rainbase/change-other", commit });
    expect(!otherBranch.ok && otherBranch.error.code).toBe("CANDIDATE_MISMATCH");
    const workerAgain = await invoke("tirion_edit", COORDINATOR, {
      changeId: CHANGE_ID,
      baseCommit: change?.candidate?.baseCommit ?? "",
      inputDigest: setup.change().mission.snapshots[SNAPSHOT_ID]?.treeDigest ?? "",
      permittedPaths: [...(change?.permittedPaths ?? [])],
      intendedEffect: change?.intendedEffect ?? "",
      acceptanceCriteria: change?.acceptanceCriteria ?? "",
      findingSummary: "x",
    });
    expect(!workerAgain.ok && workerAgain.error.code).toBe("CHANGE_NOT_EXECUTING");
    expect(setup.github.pulls[0]?.draft).toBe(true);
    const denials = setup.change().mission.events.filter((event) => event.kind === "tool_call_denied");
    expect(denials.length).toBeGreaterThanOrEqual(4);
  });
});
