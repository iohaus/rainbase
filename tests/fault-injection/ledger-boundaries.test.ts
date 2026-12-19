import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RecoveryReconciler } from "../../src/coordinator/recovery-reconciler.ts";
import { RainbaseHost } from "../../src/host/rainbase-host.ts";
import {
  AsArtifactId,
  AsAttemptId,
  AsOperationId,
  AsProcessIncarnationId,
  AsWorkerId,
  CreateSystemMonotonicClock,
  SHA256Hex,
  ValidateMissionConsistency,
  type CanonicalValue,
  type Mission,
} from "../../src/state/index.ts";
import { ToolGateway, type ReconcileOutcome } from "../../src/tools/gateway/index.ts";
import {
  COORDINATOR_ACTOR,
  CommitOutput,
  Must,
  OpenStores,
  PublishOutput,
  RECOVERY_MISSION_ID,
  SeedMission,
  StartAttempt,
  T1,
  T2,
  T3,
  type Stores,
} from "../support/recovery-fixtures.ts";
import { ScopeOf, type TestScope } from "../support/test-scope.ts";

const CHILD_HOST_READY_POLLS = 800;
const DRIVER = join(import.meta.dirname, "driver.ts");
const CHILD_ENV = { ...process.env, NODE_COMPILE_CACHE: join(import.meta.dirname, "..", "..", "node_modules", ".cache", "node-compile") };

function RunUntilKilled(scenario: string, dataDir: string, externalUrl = ""): Promise<NodeJS.Signals | null> {
  return new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [DRIVER, scenario, dataDir, externalUrl], { stdio: ["ignore", "ignore", "pipe"], env: CHILD_ENV });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", rejectExit);
    child.on("exit", (code, signal) => {
      if (signal === null) {
        rejectExit(new Error(`driver exited with ${String(code)} instead of being killed: ${stderr}`));
        return;
      }
      resolveExit(signal);
    });
  });
}

function Reopen(scope: TestScope, dataDir: string, incarnation: string): Stores {
  return scope.Keep(OpenStores(dataDir, incarnation));
}

function MissionOf(stores: Stores): Mission {
  return Must(stores.coordinator.InspectMission(RECOVERY_MISSION_ID));
}

function ExpectSafeState(stores: Stores): void {
  const mission = MissionOf(stores);
  expect(ValidateMissionConsistency(mission)).toEqual([]);
  expect(mission.tasks[T1]?.status).toBe("committed");
  expect(mission.tasks[T1]?.committedArtifactId).toBe("x-t1");
  for (const task of Object.values(mission.tasks)) {
    const committedAttempts = Object.values(mission.attempts).filter((attempt) => attempt.taskId === task.taskId && attempt.status === "committed");
    expect(committedAttempts.length, task.taskId).toBeLessThanOrEqual(1);
    if (task.committedArtifactId !== null) {
      const artifact = mission.artifacts[task.committedArtifactId];
      expect(artifact?.status).toBe("durable");
      expect(stores.artifacts.Verify(artifact?.digest ?? SHA256Hex("missing")).ok).toBe(true);
    }
  }
  expect(Object.values(mission.tasks).every((task) => task.activeLease === null)).toBe(true);
}

async function Recover(stores: Stores, operations?: ToolGateway) {
  const reconciler = new RecoveryReconciler({ coordinator: stores.coordinator, actor: COORDINATOR_ACTOR, ...(operations !== undefined ? { operations } : {}) });
  return Must(await reconciler.RecoverMission(RECOVERY_MISSION_ID));
}

interface ExternalSystem {
  readonly url: string;
  readonly writes: Set<string>;
  writeCount: number;
  requestCount: number;
}

async function StartExternalSystem(scope: TestScope): Promise<ExternalSystem> {
  const system: ExternalSystem = { url: "", writes: new Set(), writeCount: 0, requestCount: 0 };
  const server: Server = createServer((request, response) => {
    if (request.url === "/write") {
      system.requestCount += 1;
      const key = String(request.headers["idempotency-key"] ?? "");
      if (!system.writes.has(key)) {
        system.writes.add(key);
        system.writeCount += 1;
      }
      setTimeout(() => {
        response.end("written");
      }, 200);
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  scope.Defer(() => {
    server.closeAllConnections();
    server.close();
  });
  return Object.assign(system, { url: `http://127.0.0.1:${String(address.port)}` });
}

function IdempotencyKeyOf(args: CanonicalValue): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args) || !("idempotencyKey" in args)) return null;
  const key = args["idempotencyKey"];
  return typeof key === "string" ? key : null;
}

function RemoteWriteGateway(stores: Stores, system: ExternalSystem): ToolGateway {
  const gateway = new ToolGateway(stores.coordinator);
  Must(
    gateway.RegisterTool({
      name: "remote_write",
      version: "1",
      capability: "create_pull_request",
      externalSystem: "remote",
      mutatesExternalState: true,
      requiresApproval: false,
      Reconcile(args: CanonicalValue): Promise<ReconcileOutcome> {
        const key = IdempotencyKeyOf(args);
        if (key === null) return Promise.resolve({ status: "unknown", note: "no idempotency key recorded" });
        return Promise.resolve(
          system.writes.has(key)
            ? { status: "reconciled", receiptDigest: SHA256Hex(`write:${key}`), note: "Remote system holds the write" }
            : { status: "failed", note: "Remote system has no such write" },
        );
      },
      async Execute(args: CanonicalValue) {
        const key = IdempotencyKeyOf(args) ?? "";
        const response = await fetch(`${system.url}/write`, { method: "POST", headers: { "idempotency-key": key } });
        return response.ok
          ? { status: "succeeded", output: { written: key }, receiptDigest: SHA256Hex(`write:${key}`) }
          : { status: "failed", reason: `remote returned ${String(response.status)}`, retrySafe: false };
      },
    }),
  );
  return gateway;
}

describe.concurrent("Crash at each ledger and artifact commit boundary", { timeout: 30_000 }, () => {
  it("leaves only an unreferenced orphan when killed after publishing bytes but before the artifact commit", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-fault-");
    expect(await RunUntilKilled("after_publish_before_ledger", dataDir)).toBe("SIGKILL");
    const stores = Reopen(scope, dataDir, "proc-recovered");
    const report = await Recover(stores);
    expect(report.decisions).toMatchObject({ committedTaskIds: ["t1"], retryableTaskIds: ["t2"], artifactProblems: [], missionBlocked: false });
    const mission = MissionOf(stores);
    const referenced = new Set(Object.values(mission.artifacts).map((artifact) => artifact.digest));
    expect(Must(stores.artifacts.FindOrphans(referenced))).toHaveLength(1);
    ExpectSafeState(stores);
  });

  it("keeps a verified but uncommitted output out of the task result and retries the task", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-fault-");
    expect(await RunUntilKilled("after_artifact_commit_before_task_commit", dataDir)).toBe("SIGKILL");
    const stores = Reopen(scope, dataDir, "proc-recovered");
    const report = await Recover(stores);
    expect(report.decisions).toMatchObject({ interruptedAttemptIds: ["a2"], retryableTaskIds: ["t2"] });
    expect(MissionOf(stores).tasks[T2]?.committedArtifactId).toBeNull();
    expect(MissionOf(stores).workers["w2"]?.status).toBe("available");
    const retry = StartAttempt(stores.coordinator, T2, "a3", "w2");
    CommitOutput(stores.coordinator, T2, retry, PublishOutput(stores.coordinator, retry, "x-t2-retry"));
    expect(MissionOf(stores).tasks[T2]?.committedArtifactId).toBe("x-t2-retry");
    ExpectSafeState(stores);
  });

  it("never reschedules a task committed just before the kill and releases its dependants", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-fault-");
    expect(await RunUntilKilled("after_task_commit", dataDir)).toBe("SIGKILL");
    const stores = Reopen(scope, dataDir, "proc-recovered");
    const report = await Recover(stores);
    expect(report.decisions).toMatchObject({ committedTaskIds: ["t1", "t2"], retryableTaskIds: [], interruptedAttemptIds: [] });
    const scheduled = Must(stores.coordinator.PlanSchedule(RECOVERY_MISSION_ID)).map((assignment) => assignment.taskId);
    expect(scheduled).not.toContain(T1);
    expect(scheduled).not.toContain(T2);
    Must(stores.coordinator.MarkTaskReady(RECOVERY_MISSION_ID, T3, COORDINATOR_ACTOR));
    expect(Must(stores.coordinator.PlanSchedule(RECOVERY_MISSION_ID)).map((assignment) => assignment.taskId)).toEqual([T3]);
    ExpectSafeState(stores);
  });

  it("refuses a commit from the worker that held the lease before the restart", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-fault-");
    expect(await RunUntilKilled("after_start", dataDir)).toBe("SIGKILL");
    const recovered = Reopen(scope, dataDir, "proc-recovered");
    await Recover(recovered);
    const fresh = StartAttempt(recovered.coordinator, T2, "a3", "w1");

    const stale = scope.Keep(OpenStores(dataDir, "proc-killed"));
    const stalePublish = stale.coordinator.PublishAndFinalizeArtifact(RECOVERY_MISSION_ID, AsArtifactId("x-stale"), AsAttemptId("a2"), Buffer.from("{}"), "application/json", COORDINATOR_ACTOR);
    expect(stalePublish.ok).toBe(false);
    const staleCommit = stale.coordinator.CommitTaskOutcome(RECOVERY_MISSION_ID, T2, AsAttemptId("a2"), AsArtifactId("x-t1"), COORDINATOR_ACTOR);
    expect(staleCommit.ok).toBe(false);

    CommitOutput(recovered.coordinator, T2, fresh, PublishOutput(recovered.coordinator, fresh, "x-t2"));
    const mission = MissionOf(recovered);
    expect(Object.values(mission.attempts).filter((attempt) => attempt.taskId === T2 && attempt.status === "committed").map((attempt) => attempt.attemptId)).toEqual(["a3"]);
    ExpectSafeState(recovered);
  });

  for (const scenario of ["mid_external_call", "after_external_write_before_receipt"] as const) {
    it(`settles an external write interrupted ${scenario === "mid_external_call" ? "mid-call" : "after the remote applied it"} from the remote's own state`, async (context) => {
      const scope = ScopeOf(context);
      const system = await StartExternalSystem(scope);
      const dataDir = scope.DataDir("rainbase-fault-");
      expect(await RunUntilKilled(scenario, dataDir, system.url)).toBe("SIGKILL");
      const stores = Reopen(scope, dataDir, "proc-recovered");

      const blindRecovery = await Recover(stores);
      expect(blindRecovery.decisions).toMatchObject({ newlyUnknownOperationIds: ["op-t2"], uncertainAttemptIds: ["a2"], blockedTaskIds: ["t2"] });
      expect(blindRecovery.stillBlockedTaskIds).toEqual(["t2"]);
      const retryWhileUnknown = stores.coordinator.BeginTaskAttempt(
        RECOVERY_MISSION_ID,
        { taskId: T2, workerId: AsWorkerId("w2"), attemptId: AsAttemptId("a3"), leaseDurationMs: 60_000, inputDigest: SHA256Hex("retry") },
        COORDINATOR_ACTOR,
      );
      expect(retryWhileUnknown.ok).toBe(false);

      stores.Close();
      const later = Reopen(scope, dataDir, "proc-reconciled");
      const reconciled = await Recover(later, RemoteWriteGateway(later, system));
      const applied = system.writes.size === 1;
      expect(reconciled.operations).toMatchObject([{ operationId: "op-t2", outcome: applied ? "reconciled" : "failed" }]);
      expect(MissionOf(later).externalOperations[AsOperationId("op-t2")]?.status).toBe(applied ? "reconciled" : "failed");
      expect(reconciled.unblockedTaskIds).toEqual(["t2"]);
      expect(system.writeCount).toBeLessThanOrEqual(1);
      if (scenario === "after_external_write_before_receipt") {
        expect(applied).toBe(true);
      }
      ExpectSafeState(later);

      const gateway = RemoteWriteGateway(later, system);
      const retryAttempt = StartAttempt(later.coordinator, T2, "a3", "w1");
      gateway.SetTaskPolicy(RECOVERY_MISSION_ID, T2, {
        allowedCapabilities: ["create_pull_request"],
        allowedReadPaths: [],
        allowedWritePaths: [],
        allowedNetworkOrigins: [],
        maxToolCalls: 5,
        workspaceRoot: dataDir,
      });
      const requestsBeforeRetry = system.requestCount;
      const retried = await gateway.Invoke({
        missionId: RECOVERY_MISSION_ID,
        taskId: T2,
        attemptId: retryAttempt,
        actor: COORDINATOR_ACTOR,
        toolName: "remote_write",
        args: { idempotencyKey: SHA256Hex("remote write for t2") },
      });
      if (applied) {
        expect(!retried.ok && retried.error.code).toBe("OPERATION_ALREADY_APPLIED");
        expect(system.requestCount).toBe(requestsBeforeRetry);
      } else {
        expect(retried.ok).toBe(true);
        expect(system.requestCount).toBeGreaterThan(requestsBeforeRetry);
      }
      expect(system.writes.size).toBe(1);
      expect(system.writeCount).toBe(1);
    });
  }

  it("lets a new host take over a data directory whose host was killed, and recover its missions", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-fault-");
    const seeded = OpenStores(dataDir, "proc-seed");
    SeedMission(seeded.coordinator);
    StartAttempt(seeded.coordinator, T2, "a2", "w2");
    seeded.Close();

    const child = spawn(process.execPath, [DRIVER, "host_holding_lock", dataDir], { stdio: "ignore", env: CHILD_ENV });
    scope.Defer(() => {
      child.kill("SIGKILL");
    });
    for (let attempt = 0; attempt < CHILD_HOST_READY_POLLS && !existsSync(join(dataDir, "host-ready")); attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    expect(existsSync(join(dataDir, "host-ready"))).toBe(true);
    const busy = await RainbaseHost.Start({ scheduling: "manual", operatorId: "operator-1", dataDir, authToken: "t", clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-too-early")) });
    expect(!busy.ok && busy.error.code).toBe("HOST_LOCK_HELD");
    const exited = new Promise((resolveExit) => child.on("exit", resolveExit));
    child.kill("SIGKILL");
    await exited;

    const host = Must(await RainbaseHost.Start({ scheduling: "manual", operatorId: "operator-1", dataDir, authToken: "t", clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-takeover")) }));
    try {
      expect(host.recoveryReports.map((report) => report.decisions.priorIncarnationId)).toEqual(["proc-killed-host"]);
    } finally {
      await host.Close();
    }
  });
});
