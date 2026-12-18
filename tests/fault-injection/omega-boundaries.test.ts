import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RecoveryReconciler } from "../../src/coordinator/recovery-reconciler.ts";
import { AsAttemptId, ValidateMissionConsistency, type Mission } from "../../src/state/index.ts";
import {
  CHILD_STALL_MARGIN_MS,
  CHILD_TASK_TIMEOUT_MS,
  CallWriteTool,
  ExternalWrites,
  OpenRunner,
  ScriptedModel,
  WORKER_ROLE,
} from "../support/omega-fixtures.ts";
import {
  COORDINATOR_ACTOR,
  Must,
  OpenStores,
  RECOVERY_MISSION_ID,
  SeedMission,
  StartAttempt,
  T1,
  T2,
  type Stores,
} from "../support/recovery-fixtures.ts";
import { ScopeOf } from "../support/test-scope.ts";

const DRIVER = join(import.meta.dirname, "omega-driver.ts");
const CHILD_ENV = { ...process.env, NODE_COMPILE_CACHE: join(import.meta.dirname, "..", "..", "node_modules", ".cache", "node-compile") };
const STALE_THRESHOLD_MS = CHILD_TASK_TIMEOUT_MS + CHILD_STALL_MARGIN_MS;
function Sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function RunUntilKilled(scenario: string, dataDir: string): Promise<void> {
  return new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [DRIVER, scenario, dataDir], { stdio: ["ignore", "ignore", "pipe"], env: CHILD_ENV });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", (code, signal) => {
      if (signal === "SIGKILL") {
        resolveExit();
      } else {
        rejectExit(new Error(`omega driver exited with ${String(code)}: ${stderr}`));
      }
    });
  });
}

function MissionOf(stores: Stores): Mission {
  return Must(stores.coordinator.InspectMission(RECOVERY_MISSION_ID));
}

function OnlyRunId(mission: Mission): string {
  const submitted = mission.events.filter((event) => event.kind === "omega_run_submitted");
  expect(submitted).toHaveLength(1);
  const runId = submitted[0]?.details["omegaRunId"];
  if (typeof runId !== "string") throw new Error("no run id recorded");
  return runId;
}

describe.concurrent("Omega stale-run recovery and journal replay", () => {
  it("reclaims a dead worker's run after the stale threshold without repeating its journaled write, and never replays it into a new attempt", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-omega-fault-");
    const log = join(dataDir, "external-writes.log");
    await RunUntilKilled("after_tool_before_output", dataDir);
    expect(ExternalWrites(log)).toEqual(["write-k1"]);
    const stores = scope.Keep(OpenStores(dataDir, "proc-omega-recovery"));
    const finish = ScriptedModel((context) => Promise.resolve(context.toolResultCount === 0 ? CallWriteTool() : "finished after recovery"));
    const recoveryWorker = scope.Keep(
      await OpenRunner(dataDir, stores.coordinator, finish, log, {
        workerId: "recovery-worker",
        designatedRecoveryWorker: true,
        taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
        stallMarginMs: CHILD_STALL_MARGIN_MS,
      }),
    );
    expect(recoveryWorker.recoverStaleAfterMs).toBe(STALE_THRESHOLD_MS);
    const runId = OnlyRunId(MissionOf(stores));

    expect(Must(await recoveryWorker.RunNextQueued())).toBeNull();
    await Sleep(STALE_THRESHOLD_MS + 400);
    const recovered = Must(await recoveryWorker.RunNextQueued());
    expect(recovered?.omegaRunId).toBe(runId);
    expect(recovered?.status).toBe("succeeded");
    expect(recovered?.outputText).toBe("finished after recovery");
    expect(ExternalWrites(log)).toEqual(["write-k1"]);

    Must(await recoveryWorker.SubmitAttemptRun({ missionId: RECOVERY_MISSION_ID, taskId: T2, attemptId: AsAttemptId("a3"), roleId: WORKER_ROLE, prompt: "New attempt" }));
    expect(Must(await recoveryWorker.RunNextQueued())?.status).toBe("succeeded");
    expect(ExternalWrites(log)).toEqual(["write-k1", "write-k1"]);
  }, 30_000);

  it("does not reclaim a healthy run whose heartbeats keep it fresh past the recovery worker's threshold", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-omega-fault-");
    const log = join(dataDir, "external-writes.log");
    const stores = scope.Keep(OpenStores(dataDir, "proc-healthy"));
    SeedMission(stores.coordinator);
    const attempt = StartAttempt(stores.coordinator, T1, "a1", "w1");
    const recoveryBudgetMs = 3_000;
    const recoveryThresholdMs = recoveryBudgetMs + CHILD_STALL_MARGIN_MS;
    const longBudgetMs = 6_000;
    const slowModel = ScriptedModel(async () => {
      await Sleep(recoveryThresholdMs + 700);
      return "slow but healthy";
    });
    const busyWorker = scope.Keep(
      await OpenRunner(dataDir, stores.coordinator, slowModel, log, {
        workerId: "busy-worker",
        designatedRecoveryWorker: false,
        taskTimeoutMs: longBudgetMs,
        stallMarginMs: CHILD_STALL_MARGIN_MS,
      }),
    );
    expect(busyWorker.heartbeatIntervalMs).toBeLessThanOrEqual(recoveryThresholdMs - 1_000);
    const recoveryWorker = scope.Keep(
      await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("recovery worker ran it")), log, {
        workerId: "recovery-worker",
        designatedRecoveryWorker: true,
        taskTimeoutMs: recoveryBudgetMs,
        stallMarginMs: CHILD_STALL_MARGIN_MS,
      }),
    );
    Must(await busyWorker.SubmitAttemptRun({ missionId: RECOVERY_MISSION_ID, taskId: T1, attemptId: attempt, roleId: WORKER_ROLE, prompt: "Long work" }));
    const running = busyWorker.RunNextQueued();
    const reclaimed: unknown[] = [];
    expect(recoveryWorker.recoverStaleAfterMs).toBe(recoveryThresholdMs);
    const deadline = performance.now() + recoveryThresholdMs + 500;
    while (performance.now() < deadline) {
      await Sleep(150);
      const result = Must(await recoveryWorker.RunNextQueued());
      if (result !== null) reclaimed.push(result);
    }
    const finished = Must(await running);
    expect(reclaimed).toEqual([]);
    expect(finished?.status).toBe("succeeded");
    expect(finished?.outputText).toBe("slow but healthy");
  }, 30_000);

  it("replays recorded activity steps and reruns compute steps in a side-effect epoch", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-omega-fault-");
    const stores = scope.Keep(OpenStores(dataDir, "proc-epoch"));
    const runner = scope.Keep(
      await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("unused")), join(dataDir, "log"), {
        workerId: "epoch-worker",
        designatedRecoveryWorker: false,
        taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
        stallMarginMs: CHILD_STALL_MARGIN_MS,
      }),
    );
    let activityRuns = 0;
    let computeRuns = 0;
    const steps = [
      { stepId: "push", kind: "activity" as const, Run: () => Promise.resolve(++activityRuns) },
      {
        stepId: "summarize",
        kind: "compute" as const,
        Run: () => {
          computeRuns += 1;
          return Promise.resolve("summary");
        },
      },
    ];
    const first = Must(await runner.RunSideEffectEpoch("t-epoch", "epoch-1", steps));
    const second = Must(await runner.RunSideEffectEpoch("t-epoch", "epoch-1", steps));
    expect(first.steps.map((step) => step.replayed)).toEqual([false, false]);
    expect(second.steps.map((step) => [step.stepId, step.replayed, step.result])).toEqual([
      ["push", true, 1],
      ["summarize", false, "summary"],
    ]);
    expect([activityRuns, computeRuns]).toEqual([1, 2]);
  });
});

describe.concurrent("Rainbase restart at each Omega boundary", () => {
  for (const scenario of ["queued_before_claim", "running_before_tool", "after_tool_before_output"] as const) {
    it(`cancels the run and retries the task as a new attempt when killed ${scenario.replaceAll("_", " ")}`, async (context) => {
      const scope = ScopeOf(context);
      const dataDir = scope.DataDir("rainbase-omega-fault-");
      await RunUntilKilled(scenario, dataDir);
      const stores = scope.Keep(OpenStores(dataDir, "proc-recovered"));
      const omega = scope.Keep(
        await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("unused")), join(dataDir, "external-writes.log"), {
          workerId: "host-worker",
          designatedRecoveryWorker: false,
          taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
          stallMarginMs: CHILD_STALL_MARGIN_MS,
        }),
      );
      const runId = OnlyRunId(MissionOf(stores));
      const report = Must(await new RecoveryReconciler({ coordinator: stores.coordinator, actor: COORDINATOR_ACTOR, omega }).RecoverMission(RECOVERY_MISSION_ID));
      expect(report.decisions).toMatchObject({ committedTaskIds: ["t1"], retryableTaskIds: ["t2"], interruptedAttemptIds: ["a2"] });
      expect(report.omegaRuns).toMatchObject([{ omegaRunId: runId, attemptId: "a2", boundary: "new_attempt", cancelled: true }]);
      expect(Must(await omega.InspectRun(runId))?.status).toBe("cancelled");
      expect(Must(await omega.RunNextQueued())).toBeNull();
      expect(ValidateMissionConsistency(MissionOf(stores))).toEqual([]);
    }, 30_000);
  }

  it("keeps a task committed just before the kill even though its Omega run never finished", async (context) => {
      const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-omega-fault-");
    await RunUntilKilled("after_commit_before_run_completes", dataDir);
    const stores = scope.Keep(OpenStores(dataDir, "proc-recovered"));
    const omega = scope.Keep(
      await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("unused")), join(dataDir, "external-writes.log"), {
        workerId: "host-worker",
        designatedRecoveryWorker: false,
        taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
        stallMarginMs: CHILD_STALL_MARGIN_MS,
      }),
    );
    const report = Must(await new RecoveryReconciler({ coordinator: stores.coordinator, actor: COORDINATOR_ACTOR, omega }).RecoverMission(RECOVERY_MISSION_ID));
    expect(report.decisions).toMatchObject({ committedTaskIds: ["t1", "t2"], retryableTaskIds: [], interruptedAttemptIds: [] });
    expect(report.omegaRuns).toMatchObject([{ attemptId: "a2", boundary: "new_attempt", cancelled: true }]);
    const scheduled = Must(stores.coordinator.PlanSchedule(RECOVERY_MISSION_ID)).map((assignment) => assignment.taskId);
    expect(scheduled).not.toContain(T2);
    expect(MissionOf(stores).tasks[T2]?.committedArtifactId).toBe("x-t2");
  }, 30_000);
});
