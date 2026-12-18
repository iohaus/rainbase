import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuildDefaultCrew,
  ComputeCrewDigest,
  MAX_COMPACT_HANDOFF_BYTES,
  ParseRemediationProposal,
  ParseReviewReport,
  ParseTriageReport,
  RunTriageSlice,
  SerializeCompactHandoff,
  TRIAGE_ROLE_ID,
} from "../../src/agents/index.ts";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { RunLogProjector } from "../../src/events/run-log-projector.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import { OmegaRunner, type OmegaTextModelHandler } from "../../src/runtime/omega/index.ts";
import {
  AsAttemptId,
  AsMissionId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsTaskId,
  type Actor,
  type CanonicalValue,
  type Clock,
  type ClockReading,
  type RunPolicy,
} from "../../src/state/index.ts";
import { ToolGateway } from "../../src/tools/gateway/index.ts";
import { BuildSourceSnapshot } from "../../src/tools/github/index.ts";
import { SonarQubeClient } from "../../src/tools/sonarqube/index.ts";

const HUMAN: Actor = { actorId: "operator-1", role: "human" };
const tempDirs: string[] = [];

function CreateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function CreateClock(): Clock {
  let monotonicMs = 0;
  const incarnation = AsProcessIncarnationId("proc-triage-test");
  return {
    clockSource: "test.monotonic",
    processIncarnation: incarnation,
    Read(): ClockReading {
      monotonicMs += 100;
      return {
        monotonicMs,
        wallClockUtc: new Date(1_700_000_000_000 + monotonicMs).toISOString(),
        clockSource: "test.monotonic",
        processIncarnation: incarnation,
      };
    },
  };
}

function InitTempGitRepo(): { readonly repoDir: string; readonly commitSha: string } {
  const repoDir = CreateTempDir("rainbase-triage-repo-");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Rainbase Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }), "utf8");
  writeFileSync(join(repoDir, "sort.ts"), "export const items = ['b', 'a'].sort((l, r) => l.localeCompare(r));\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: repoDir, stdio: "ignore" });
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, commitSha };
}

function CreateDefaultPolicy(): RunPolicy {
  return {
    policyId: AsPolicyId("policy-triage-1"),
    missionDeadlineMs: 3_600_000,
    taskTimeoutMs: 60_000,
    retryLimit: 2,
    workerLimit: 1,
    tokenBudget: 100_000,
    checkerCpuLimit: 1,
    checkerMemoryMb: 512,
    checkerTimeoutMs: 10_000,
    artifactLimit: 20,
    maxArtifactBytes: 65_536,
    allowedMediaTypes: ["application/json"],
    delegationLimit: 2,
    writeScope: [],
    networkScope: ["https://sonarcloud.io"],
    maxEvidenceGapSeconds: 900,
    allowDynamicPlanning: false,
    evidenceRuleSet: "strict",
    remediation: null,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Crew definitions and output contracts", () => {
  it("computes deterministic crew digests that change when instructions, tools, or model change", () => {
    const crewA = BuildDefaultCrew("mock/triage-model", "1.0.0");
    const crewB = BuildDefaultCrew("mock/triage-model", "1.0.0");
    const crewDifferentModel = BuildDefaultCrew("mock/other-model", "1.0.0");

    expect(crewA.ok).toBe(true);
    expect(crewB.ok).toBe(true);
    expect(crewDifferentModel.ok).toBe(true);
    if (!crewA.ok || !crewB.ok || !crewDifferentModel.ok) return;

    expect(crewA.value.digest).toBe(crewB.value.digest);
    expect(crewA.value.digest).not.toBe(crewDifferentModel.value.digest);

    const modifiedRoles = crewA.value.roles.map((role, index) =>
      index === 0 ? { ...role, instructions: `${role.instructions} Extra rule.` } : role,
    );
    const modifiedDigest = ComputeCrewDigest("1.0.0", modifiedRoles);
    expect(modifiedDigest.ok).toBe(true);
    if (modifiedDigest.ok) {
      expect(modifiedDigest.value).not.toBe(crewA.value.digest);
    }
  });

  it("enforces strict schemas on triage, proposal, review, and compact handoff bounds", () => {
    const commit = "a".repeat(40);
    const validTriage = ParseTriageReport(
      JSON.stringify({
        schemaVersion: "1.0",
        snapshotCommit: commit,
        sonarqubeProjectKey: "org_demo",
        analysisId: "AN-1",
        items: [
          {
            issueKey: "AX-1",
            rule: "typescript:S2871",
            severity: "MAJOR",
            filePath: "sort.ts",
            lineStart: 1,
            lineEnd: 1,
            rationale: "Bare sort mutates order inconsistently across locales",
            priority: "medium",
            uncertainty: "Low; single call site inspected",
            disposition: "candidate_for_fix",
            evidenceRefs: ["sonar:AX-1", "file:sort.ts:1"],
          },
        ],
        summary: "One candidate issue identified",
      }),
    );
    expect(validTriage.ok).toBe(true);

    const invalidTriage = ParseTriageReport(JSON.stringify({ schemaVersion: "1.0", snapshotCommit: "main" }));
    expect(invalidTriage.ok).toBe(false);

    const validProposal = ParseRemediationProposal(
      JSON.stringify({
        schemaVersion: "1.0",
        baseCommit: commit,
        issueKey: "AX-1",
        permittedPaths: ["sort.ts"],
        intendedEffect: "Provide localeCompare comparator to Array.prototype.sort",
        acceptanceChecks: ["npm run typecheck", "npm test"],
        riskClass: "low_bounded",
        rationale: "Isolated single-line fix",
      }),
    );
    expect(validProposal.ok).toBe(true);

    const validReview = ParseReviewReport(
      JSON.stringify({
        schemaVersion: "1.0",
        targetArtifactId: "artifact-triage-1",
        verdict: "supported",
        challengedClaims: [],
        scopeViolations: [],
        missingEvidence: [],
        summary: "Evidence supports triage report",
      }),
    );
    expect(validReview.ok).toBe(true);

    const oversized = SerializeCompactHandoff({ blob: "x".repeat(MAX_COMPACT_HANDOFF_BYTES + 1024) });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.error.category).toBe("resource_limit");
    }
  });
});

describe("OmegaRunner and end-to-end SonarQube triage workflow", () => {
  it("runs triage and independent review over pinned snapshot, persists provenance and journal, and projects run log", async () => {
    const dataDir = CreateTempDir("rainbase-triage-data-");
    const { repoDir, commitSha } = InitTempGitRepo();
    const snapshotRes = BuildSourceSnapshot({ repoDir, repository: "org/demo", commitSha });
    expect(snapshotRes.ok).toBe(true);
    if (!snapshotRes.ok) return;

    const ledgerRes = MissionLedger.Open(join(dataDir, "rainbase.sqlite"));
    expect(ledgerRes.ok).toBe(true);
    if (!ledgerRes.ok) return;
    const ledger = ledgerRes.value;

    const missionId = AsMissionId("mission-triage-e2e");
    const logPath = join(dataDir, "runs", `${missionId}.jsonl`);
    const artifacts = new ArtifactStore(join(dataDir, "artifacts"));
    const runLog = new RunLogProjector(logPath);
    const clock = CreateClock();
    const coordinator = new MissionCoordinator({ ledger, artifacts, clock, runLog });

    const sonarClient = new SonarQubeClient({
      baseUrl: "https://sonarcloud.io",
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              total: 1,
              p: 1,
              ps: 50,
              issues: [
                {
                  key: "AX-100",
                  rule: "typescript:S2871",
                  severity: "MAJOR",
                  component: "org_demo:sort.ts",
                  message: "Provide a compare function",
                  status: "OPEN",
                  line: 1,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
    });

    const gateway = new ToolGateway(coordinator, clock);
    gateway.RegisterTool({
      name: "sonarqube.search_issues",
      version: "1.0.0",
      capability: "read_sonarqube",
      externalSystem: "sonarqube",
      mutatesExternalState: false,
      requiresApproval: false,
      async Execute(args: CanonicalValue) {
        const record: Readonly<Record<string, CanonicalValue>> =
          args !== null && typeof args === "object" && !Array.isArray(args)
            ? (args as Readonly<Record<string, CanonicalValue>>)
            : {};
        const projectKey = typeof record["projectKey"] === "string" ? record["projectKey"] : "";
        const branch = typeof record["branch"] === "string" ? record["branch"] : undefined;
        const result = await sonarClient.SearchIssues(projectKey, branch !== undefined ? { branch } : {});
        if (!result.ok) {
          return { status: "failed", reason: result.error.message, retrySafe: true };
        }
        return { status: "succeeded", output: result.value };
      },
    });

    const crewRes = BuildDefaultCrew("mock/triage-model", "1.0.0");
    expect(crewRes.ok).toBe(true);
    if (!crewRes.ok) return;

    const mockHandler: OmegaTextModelHandler = {
      id: "mock/triage-model",
      Generate(prompt): Promise<string> {
        if (prompt.includes("Independently review triage artifact")) {
          return Promise.resolve(
            JSON.stringify({
              schemaVersion: "1.0",
              targetArtifactId: "artifact-triage-1",
              verdict: "supported",
              challengedClaims: [],
              scopeViolations: [],
              missingEvidence: [],
              summary: "Triage evidence matches SonarQube issue AX-100.",
            }),
          );
        }
        return Promise.resolve(
          JSON.stringify({
            schemaVersion: "1.0",
            snapshotCommit: commitSha,
            sonarqubeProjectKey: "org_demo",
            analysisId: null,
            items: [
              {
                issueKey: "AX-100",
                rule: "typescript:S2871",
                severity: "MAJOR",
                filePath: "sort.ts",
                lineStart: 1,
                lineEnd: 1,
                rationale: "Bare sort call needs localeCompare comparator",
                priority: "medium",
                uncertainty: "Low",
                disposition: "candidate_for_fix",
                evidenceRefs: ["sonar:AX-100"],
              },
            ],
            summary: "Identified one bounded fix candidate.",
          }),
        );
      },
    };

    const runnerRes = await OmegaRunner.Open({
      dataDir,
      coordinator,
      roles: crewRes.value.roles,
      crewConfigDigest: crewRes.value.digest,
      modelHandlers: [mockHandler],
      workerId: "omega-worker-1",
      designatedRecoveryWorker: true,
      taskTimeoutMs: 30_000,
      stallMarginMs: 15_000,
    });
    expect(runnerRes.ok).toBe(true);
    if (!runnerRes.ok) return;
    const runner = runnerRes.value;

    try {
      expect(runner.recoverStaleAfterMs).toBe(45_000);

      const outcome = await RunTriageSlice({
        missionId,
        snapshot: snapshotRes.value,
        policy: CreateDefaultPolicy(),
        crewConfigDigest: crewRes.value.digest,
        sonarqubeProjectKey: "org_demo",
        sonarqubeBranch: "main",
        workspaceRoot: repoDir,
        humanActor: HUMAN,
        coordinator,
        gateway,
        omegaRunner: runner,
      });

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;

      expect(outcome.value.disagreementDetected).toBe(false);
      expect(outcome.value.triageReport.items[0]?.issueKey).toBe("AX-100");
      expect(outcome.value.reviewReport.verdict).toBe("supported");

      const missionRes = coordinator.InspectMission(missionId);
      expect(missionRes.ok).toBe(true);
      if (!missionRes.ok) return;

      const omegaSubmitEvents = missionRes.value.events.filter((e) => e.kind === "omega_run_submitted");
      expect(omegaSubmitEvents.length).toBe(2);
      expect(omegaSubmitEvents[0]?.details["omegaRunId"]).toBe(outcome.value.triageOmegaRunId);
      expect(omegaSubmitEvents[1]?.details["omegaRunId"]).toBe(outcome.value.reviewOmegaRunId);

      const inspected = await runner.InspectRun(outcome.value.triageOmegaRunId);
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.value?.status).toBe("succeeded");
      }

      const logLines = readFileSync(logPath, "utf8").trim().split("\n");
      expect(logLines.length).toBe(missionRes.value.events.length);

      const savedStep = await runner.SaveJournalStep({
        idempotencyKey: "step-key-1",
        taskId: "triage-sonarqube",
        epochId: "epoch-1",
        stepId: "fetch-issues",
        result: { issueCount: 1 },
      });
      expect(savedStep.ok).toBe(true);

      const cancelledSubmit = await runner.SubmitAttemptRun({
        missionId,
        taskId: AsTaskId("triage-sonarqube"),
        attemptId: AsAttemptId("attempt-cancel-check"),
        roleId: TRIAGE_ROLE_ID,
        prompt: "Will be cancelled",
      });
      expect(cancelledSubmit.ok).toBe(true);
      if (cancelledSubmit.ok) {
        const cancelRes = await runner.CancelRun(
          missionId,
          AsTaskId("triage-sonarqube"),
          AsAttemptId("attempt-cancel-check"),
          cancelledSubmit.value.omegaRunId,
          "Operator requested cancellation",
          HUMAN,
        );
        expect(cancelRes.ok).toBe(true);
        if (cancelRes.ok) {
          expect(cancelRes.value.status).toBe("cancelled");
        }
      }

      runner.Close();

      const reopenedRes = await OmegaRunner.Open({
        dataDir,
        coordinator,
        roles: crewRes.value.roles,
        crewConfigDigest: crewRes.value.digest,
        modelHandlers: [mockHandler],
        workerId: "omega-worker-1",
        designatedRecoveryWorker: false,
        taskTimeoutMs: 30_000,
      });
      expect(reopenedRes.ok).toBe(true);
      if (reopenedRes.ok) {
        const readBack = await reopenedRes.value.ReadJournalStep("step-key-1");
        expect(readBack.ok).toBe(true);
        if (readBack.ok) {
          expect(readBack.value).not.toBeNull();
        }
        reopenedRes.value.Close();
      }
    } finally {
      runner.Close();
      ledger.Close();
    }
  });
});
