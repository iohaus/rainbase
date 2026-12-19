import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AsApprovalId,
  AsApprovalRequestId,
  AsAttemptId,
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  ComputeTaskKey,
  SHA256Hex,
  type Actor,
  type Clock,
  type ClockReading,
  type RunPolicy,
  type SourceSnapshot,
  type TaskDefinition,
} from "../../src/state/index.ts";
import { ToolGateway, type ToolHandlerOutcome } from "../../src/tools/gateway/index.ts";

const HUMAN_ACTOR: Actor = { actorId: "ezeo", role: "human" };
const COORDINATOR_ACTOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };
const AGENT_ACTOR: Actor = { actorId: "triage-agent", role: "agent" };

function CreateMutableClock(): { readonly clock: Clock; readonly advance: (ms: number) => void } {
  let monotonicMs = 0;
  const incarnation = AsProcessIncarnationId("proc-gateway-test");
  return {
    clock: {
      clockSource: "test.monotonic",
      processIncarnation: incarnation,
      Read(): ClockReading {
        return {
          monotonicMs,
          wallClockUtc: "2026-12-18T12:00:00.000Z",
          clockSource: "test.monotonic",
          processIncarnation: incarnation,
        };
      },
    },
    advance: (ms: number): void => {
      monotonicMs += ms;
    },
  };
}

function SetupMissionFixture(workDir: string): {
  readonly ledger: MissionLedger;
  readonly coordinator: MissionCoordinator;
  readonly gateway: ToolGateway;
  readonly advanceClock: (ms: number) => void;
  readonly workspaceRoot: string;
} {
  const dbPath = join(workDir, "rainbase.sqlite");
  const artDir = join(workDir, "artifacts");
  const workspaceRoot = join(workDir, "workspace");
  mkdirSync(join(workspaceRoot, "src"), { recursive: true });
  writeFileSync(join(workspaceRoot, "src", "sample.ts"), "export const x = 1;\n");

  const opened = MissionLedger.Open(dbPath);
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  const { clock, advance } = CreateMutableClock();
  const coordinator = new MissionCoordinator({
    ledger: opened.value,
    artifacts: new ArtifactStore(artDir),
    clock,
  });

  const missionId = AsMissionId("m-gw");
  const policy: RunPolicy = {
    policyId: AsPolicyId("pol-gw"),
    missionDeadlineMs: 3600_000,
    taskTimeoutMs: 60_000,
    retryLimit: 2,
    workerLimit: 1,
    tokenBudget: 50_000,
    checkerCpuLimit: 1,
    checkerMemoryMb: 512,
    checkerTimeoutMs: 10_000,
    artifactLimit: 20,
    maxArtifactBytes: 65_536,
    allowedMediaTypes: ["application/json"],
    delegationLimit: 2,
    writeScope: ["src/"],
    networkScope: ["https://sonarcloud.io"],
    maxEvidenceGapSeconds: 900,
    allowDynamicPlanning: false,
    evidenceRuleSet: "strict",
    remediation: null,
  };
  const snapshot: SourceSnapshot = {
    snapshotId: AsSnapshotId("snap-1"),
    repository: "iohaus/rainbase",
    commit: "a".repeat(40),
    treeDigest: SHA256Hex("tree"),
    dependencyDigest: SHA256Hex("deps"),
    buildConfigDigest: SHA256Hex("cfg"),
    submoduleDigests: {},
    workingTreeDigest: null,
  };
  const key = ComputeTaskKey({
    missionId,
    kind: "triage",
    snapshotId: snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    contractVersion: "v1",
  });
  if (!key.ok) throw new Error(key.error.message);
  const t1: TaskDefinition = {
    taskId: AsTaskId("t1"),
    taskKey: key.value,
    createdInRevision: AsMissionRevisionId("rev-1"),
    kind: "triage",
    snapshotId: snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    dependencies: [],
    role: "triage",
    acceptanceRule: "schema-v1",
    contractVersion: "v1",
    budget: { maxDurationMs: 30_000, maxTokens: 5000, maxRetries: 2, maxArtifacts: 5, maxDelegations: 1 },
    writeScope: ["src/"],
  };

  const created = coordinator.CreateMission(
    {
      missionId,
      initialRevision: {
        revisionId: AsMissionRevisionId("rev-1"),
        missionId,
        parentRevisionId: null,
        objective: "Mediated tool gateway verification",
        targetRule: "pinned-main",
        requiredTaskIds: [t1.taskId],
        requiredPropertyIds: [],
        policyId: policy.policyId,
        crewConfigDigest: SHA256Hex("crew-v1"),
        createdBy: HUMAN_ACTOR,
        approvalId: null,
        priorEvidenceNote: null,
        createdAtUtc: "2026-12-18T12:00:00.000Z",
      },
      policy,
      initialSnapshot: snapshot,
      initialTasks: [t1],
      initialSpecifications: [],
      initialProperties: [],
      initialWorkers: [{ workerId: AsWorkerId("w1"), status: "available", activeAttemptId: null }],
    },
    HUMAN_ACTOR,
  );
  if (!created.ok) throw new Error(created.error.message);
  if (!coordinator.LaunchMission(missionId, HUMAN_ACTOR).ok) throw new Error("launch failed");
  if (!coordinator.MarkTaskReady(missionId, t1.taskId, COORDINATOR_ACTOR).ok) throw new Error("ready failed");
  if (
    !coordinator.BeginTaskAttempt(
      missionId,
      {
        taskId: t1.taskId,
        workerId: AsWorkerId("w1"),
        attemptId: AsAttemptId("a1"),
        leaseDurationMs: 5000,
        inputDigest: SHA256Hex("in"),
      },
      COORDINATOR_ACTOR,
    ).ok
  ) {
    throw new Error("attempt failed");
  }

  const gateway = new ToolGateway(coordinator);
  gateway.SetTaskPolicy(missionId, t1.taskId, {
    allowedCapabilities: ["read_repository", "read_sonarqube", "write_workspace", "create_pull_request"],
    allowedReadPaths: ["src/"],
    allowedWritePaths: ["src/"],
    allowedNetworkOrigins: ["https://sonarcloud.io"],
    maxToolCalls: 10,
    workspaceRoot,
  });

  return { ledger: opened.value, coordinator, gateway, advanceClock: advance, workspaceRoot };
}

describe("Mediated ToolGateway authorization, scope isolation, and external-operation safety", () => {
  it("mediates authorized calls, records receipts, and rejects unauthorized capabilities, paths, symlinks, and origins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-gw-"));
    let ledger: MissionLedger | undefined;
    try {
      const setup = SetupMissionFixture(dir);
      ledger = setup.ledger;
      const { gateway, coordinator, workspaceRoot } = setup;
      const missionId = AsMissionId("m-gw");
      const taskId = AsTaskId("t1");
      const attemptId = AsAttemptId("a1");

      gateway.RegisterTool({
        name: "sonarqube.search_issues",
        version: "1.0.0",
        capability: "read_sonarqube",
        externalSystem: "sonarqube_cloud",
        mutatesExternalState: false,
        requiresApproval: false,
        Execute() {
          return Promise.resolve({ status: "succeeded", output: { issues: ["SQ-42"] } });
        },
      });
      gateway.RegisterTool({
        name: "repo.read_file",
        version: "1.0.0",
        capability: "read_repository",
        externalSystem: "local_workspace",
        mutatesExternalState: false,
        requiresApproval: false,
        Execute(_args, ctx) {
          return Promise.resolve({ status: "succeeded", output: { resolved: ctx.resolvedPaths } });
        },
      });
      gateway.RegisterTool({
        name: "shell.exec_tests",
        version: "1.0.0",
        capability: "run_tests",
        externalSystem: "container_runner",
        mutatesExternalState: false,
        requiresApproval: false,
        Execute() {
          return Promise.resolve({ status: "succeeded", output: { passed: true } });
        },
      });

      const okRes = await gateway.Invoke<{ readonly issues: readonly string[] }>({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "sonarqube.search_issues",
        args: { projectKey: "iohaus_rainbase" },
        targetUrls: ["https://sonarcloud.io/api/issues/search?componentKeys=iohaus_rainbase"],
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.value.output.issues).toEqual(["SQ-42"]);
      }

      const deniedCapability = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "shell.exec_tests",
        args: {},
      });
      expect(deniedCapability.ok).toBe(false);
      if (!deniedCapability.ok) {
        expect(deniedCapability.error.code).toBe("CAPABILITY_DENIED");
      }

      const traversal = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "repo.read_file",
        args: { path: "../rainbase.sqlite" },
        readPaths: ["../rainbase.sqlite"],
      });
      expect(traversal.ok).toBe(false);
      if (!traversal.ok) {
        expect(traversal.error.code).toBe("PATH_TRAVERSAL_DENIED");
      }

      const outsideFile = join(dir, "secret.txt");
      writeFileSync(outsideFile, "top-secret");
      symlinkSync(outsideFile, join(workspaceRoot, "src", "link.ts"));
      const symlinkAttempt = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "repo.read_file",
        args: { path: "src/link.ts" },
        readPaths: ["src/link.ts"],
      });
      expect(symlinkAttempt.ok).toBe(false);
      if (!symlinkAttempt.ok) {
        expect(symlinkAttempt.error.code).toBe("SYMLINK_ESCAPE_DENIED");
      }

      const badOrigin = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "sonarqube.search_issues",
        args: { url: "https://evil.example/steal" },
        targetUrls: ["https://evil.example/steal"],
      });
      expect(badOrigin.ok).toBe(false);
      if (!badOrigin.ok) {
        expect(badOrigin.error.code).toBe("NETWORK_ORIGIN_DENIED");
      }

      const events = coordinator.ListEvents(missionId);
      expect(events.ok).toBe(true);
      if (events.ok) {
        const denials = events.value.filter((e) => e.kind === "tool_call_denied");
        expect(denials.length).toBe(4);
      }
    } finally {
      ledger?.Close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks blind retries after an ambiguous external failure and rejects calls on expired leases or missing approvals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-gw-fault-"));
    let ledger: MissionLedger | undefined;
    try {
      const setup = SetupMissionFixture(dir);
      ledger = setup.ledger;
      const { gateway, coordinator, advanceClock } = setup;
      const missionId = AsMissionId("m-gw");
      const taskId = AsTaskId("t1");
      const attemptId = AsAttemptId("a1");

      let prExecutions = 0;
      gateway.RegisterTool({
        name: "github.create_pr",
        version: "1.0.0",
        capability: "create_pull_request",
        externalSystem: "github",
        mutatesExternalState: true,
        requiresApproval: true,
        approvalActionKind: "create_pull_request",
        Execute() {
          prExecutions += 1;
          return Promise.resolve({ status: "ambiguous", reason: "Connection dropped after POST" });
        },
      });

      const noApproval = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "github.create_pr",
        args: { branch: "fix/sq-1" },
      });
      expect(noApproval.ok).toBe(false);
      if (!noApproval.ok) {
        expect(noApproval.error.code).toBe("APPROVAL_REQUIRED");
      }

      const scope = gateway.ApprovalScopeFor({ missionId, taskId, toolName: "github.create_pr", args: { branch: "fix/sq-1" } });
      if (!scope.ok) throw new Error(scope.error.message);

      expect(
        coordinator.OpenApprovalRequest(
          missionId,
          {
            requestId: AsApprovalRequestId("req-pr-1"),
            missionId,
            revisionId: AsMissionRevisionId("rev-1"),
            requestedBy: AGENT_ACTOR,
            actionKind: scope.value.actionKind,
            scopeDigest: scope.value.scopeDigest,
            scopeDocument: scope.value.scopeDocument,
            targetRefs: scope.value.targetRefs,
            rationale: "Open review PR",
            blocking: false,
            singleUse: false,
            createdAtUtc: "2026-12-18T12:00:00.000Z",
            expiresAtUtc: "2026-12-18T14:00:00.000Z",
          },
          COORDINATOR_ACTOR,
        ).ok,
      ).toBe(true);

      expect(
        coordinator.RecordHumanDecision(
          missionId,
          {
            approvalId: AsApprovalId("app-pr-1"),
            requestId: AsApprovalRequestId("req-pr-1"),
            decision: "approved",
            expiresAtUtc: "2026-12-18T14:00:00.000Z",
          },
          HUMAN_ACTOR,
        ).ok,
      ).toBe(true);

      const firstCall = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "github.create_pr",
        args: { branch: "fix/sq-1" },
        approvalId: AsApprovalId("app-pr-1"),
      });
      expect(firstCall.ok).toBe(false);
      if (!firstCall.ok) {
        expect(firstCall.error.category).toBe("unknown_external");
      }
      expect(prExecutions).toBe(1);

      const blindRetry = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "github.create_pr",
        args: { branch: "fix/sq-1" },
        approvalId: AsApprovalId("app-pr-1"),
      });
      expect(blindRetry.ok).toBe(false);
      if (!blindRetry.ok) {
        expect(blindRetry.error.code).toBe("UNKNOWN_OPERATION_BLOCKS_RETRY");
      }
      expect(prExecutions).toBe(1);

      advanceClock(10_000);
      expect(coordinator.RecordElapsedTime(missionId, COORDINATOR_ACTOR).ok).toBe(true);
      const staleLeaseCall = await gateway.Invoke({
        missionId,
        taskId,
        attemptId,
        actor: AGENT_ACTOR,
        toolName: "github.create_pr",
        args: { branch: "fix/sq-2" },
        approvalId: AsApprovalId("app-pr-1"),
      });
      expect(staleLeaseCall.ok).toBe(false);
      if (!staleLeaseCall.ok) {
        expect(staleLeaseCall.error.code).toBe("STALE_OR_INACTIVE_LEASE");
      }
    } finally {
      ledger?.Close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never starts a second execution of the same logical write while the first is still outstanding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-gw-inflight-"));
    let ledger: MissionLedger | undefined;
    try {
      const setup = SetupMissionFixture(dir);
      ledger = setup.ledger;
      const { gateway, coordinator } = setup;
      const missionId = AsMissionId("m-gw");
      let executions = 0;
      const pending: ((outcome: ToolHandlerOutcome) => void)[] = [];
      gateway.RegisterTool({
        name: "remote.write",
        version: "1.0.0",
        capability: "write_workspace",
        externalSystem: "remote",
        mutatesExternalState: true,
        requiresApproval: false,
        Execute() {
          executions += 1;
          return new Promise<ToolHandlerOutcome>((resolve) => {
            pending.push(resolve);
          });
        },
      });
      const request = { missionId, taskId: AsTaskId("t1"), attemptId: AsAttemptId("a1"), actor: AGENT_ACTOR, toolName: "remote.write", args: { path: "src/a.ts", content: "x" } };

      const first = gateway.Invoke(request);
      const second = await gateway.Invoke(request);
      expect(!second.ok && second.error.code).toBe("OPERATION_IN_FLIGHT");
      expect(executions).toBe(1);

      pending[0]?.({ status: "succeeded", output: { written: true } });
      expect((await first).ok).toBe(true);
      const third = await gateway.Invoke(request);
      expect(!third.ok && third.error.code).toBe("OPERATION_ALREADY_APPLIED");
      expect(executions).toBe(1);

      const mission = coordinator.InspectMission(missionId);
      if (!mission.ok) throw new Error(mission.error.message);
      const writes = Object.values(mission.value.externalOperations).filter((operation) => operation.kind === "remote.write@1.0.0");
      expect(writes.map((operation) => operation.status)).toEqual(["reconciled"]);
      expect(mission.value.events.filter((event) => event.kind === "tool_call_denied").map((event) => event.details["errorCode"])).toEqual([
        "OPERATION_IN_FLIGHT",
        "OPERATION_ALREADY_APPLIED",
      ]);
    } finally {
      ledger?.Close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("authorizes a tool call only for the exact scope a human approved, and only once for a single-use approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-gw-approval-"));
    let ledger: MissionLedger | undefined;
    try {
      const setup = SetupMissionFixture(dir);
      ledger = setup.ledger;
      const { gateway, coordinator, workspaceRoot } = setup;
      mkdirSync(join(workspaceRoot, "src"), { recursive: true });
      const missionId = AsMissionId("m-gw");
      const taskId = AsTaskId("t1");
      let executions = 0;
      gateway.RegisterTool({
        name: "github.open_pr",
        version: "2.0.0",
        capability: "create_pull_request",
        externalSystem: "github",
        mutatesExternalState: true,
        reappliesSafely: true,
        requiresApproval: true,
        approvalActionKind: "create_pull_request",
        Execute() {
          executions += 1;
          return Promise.resolve({ status: "succeeded", output: { number: executions } });
        },
      });
      const approved = {
        missionId,
        taskId,
        attemptId: AsAttemptId("a1"),
        actor: AGENT_ACTOR,
        toolName: "github.open_pr",
        args: { branch: "fix/sq-1", title: "Fix rule" },
        writePaths: ["src/a.ts"],
        targetUrls: ["https://sonarcloud.io/api/issues"],
      };
      const scope = gateway.ApprovalScopeFor(approved);
      if (!scope.ok) throw new Error(scope.error.message);
      expect(scope.value).toMatchObject({ actionKind: "create_pull_request", targetRefs: [taskId] });
      expect(
        coordinator.OpenApprovalRequest(
          missionId,
          {
            requestId: AsApprovalRequestId("req-open-pr"),
            missionId,
            revisionId: AsMissionRevisionId("rev-1"),
            requestedBy: AGENT_ACTOR,
            actionKind: scope.value.actionKind,
            scopeDigest: scope.value.scopeDigest,
            scopeDocument: scope.value.scopeDocument,
            targetRefs: scope.value.targetRefs,
            rationale: "Open the review pull request",
            blocking: false,
            singleUse: true,
            createdAtUtc: "2026-12-18T12:00:00.000Z",
            expiresAtUtc: "2026-12-18T14:00:00.000Z",
          },
          COORDINATOR_ACTOR,
        ).ok,
      ).toBe(true);
      const approvalId = AsApprovalId("app-open-pr");
      expect(
        coordinator.RecordHumanDecision(missionId, { approvalId, requestId: AsApprovalRequestId("req-open-pr"), decision: "approved", expiresAtUtc: null }, HUMAN_ACTOR).ok,
      ).toBe(true);

      const altered = [
        { ...approved, args: { branch: "fix/sq-1", title: "Rewrite everything" } },
        { ...approved, writePaths: ["src/b.ts"] },
        { ...approved, writePaths: [], readPaths: ["src/a.ts"] },
        { ...approved, targetUrls: ["https://sonarcloud.io/api/other"] },
      ];
      for (const request of altered) {
        const refused = await gateway.Invoke({ ...request, approvalId });
        expect(!refused.ok && refused.error.code).toBe("APPROVAL_SCOPE_MISMATCH");
      }
      expect(executions).toBe(0);

      const granted = await gateway.Invoke({ ...approved, approvalId });
      expect(granted.ok).toBe(true);
      const replay = await gateway.Invoke({ ...approved, approvalId });
      expect(!replay.ok && replay.error.code).toBe("APPROVAL_ALREADY_USED");
      expect(executions).toBe(1);

      const mission = coordinator.InspectMission(missionId);
      if (!mission.ok || !granted.ok) throw new Error("mission or call missing");
      const requested = mission.value.events.filter((event) => event.kind === "external_operation_requested" && event.approvalId === approvalId);
      expect(requested.map((event) => event.externalOperationId)).toEqual([granted.value.operationId]);
      expect(mission.value.approvalConsumptions).toEqual([
        expect.objectContaining({ approvalId, eventId: requested[0]?.eventId, actionDigest: scope.value.scopeDigest }),
      ]);
    } finally {
      ledger?.Close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
