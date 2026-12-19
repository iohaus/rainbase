import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { MissionDriver } from "../../src/host/mission-driver.ts";
import type { AttemptOutcome, AttemptWork, TaskExecutor } from "../../src/host/task-executor.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AsMissionId,
  AsProcessIncarnationId,
  CreateSystemMonotonicClock,
  Err,
  MakeError,
  Ok,
  type Mission,
  type Result,
} from "../../src/state/index.ts";
import { HOST_OPERATOR, HostMissionInput, type TaskSpec } from "../support/host-fixtures.ts";
import { ScopeOf, type TestScope } from "../support/test-scope.ts";

type Step = "output" | "reject" | "fail" | "unknown" | "hang";

const KIND = "analysis";
const TICK_MS = 15;
const SHORT_LEASE_MS = 150;
const BUDGET_MS = 10_000;
const POLL_MS = 20;
const QUIET_TICKS = 20;
const SPARE_WORKERS = 3;

class ScriptedExecutor implements TaskExecutor {
  readonly taskKind = KIND;
  readonly calls: string[] = [];
  private readonly scripts: Map<string, Step[]>;
  private readonly held: (() => void)[] = [];

  constructor(scripts: Readonly<Record<string, readonly Step[]>>) {
    this.scripts = new Map(Object.entries(scripts).map(([task, steps]) => [task, [...steps]]));
  }

  async Execute(work: AttemptWork): Promise<Result<AttemptOutcome>> {
    this.calls.push(work.attemptId);
    const step = this.scripts.get(work.task.taskId)?.shift() ?? "output";
    switch (step) {
      case "reject":
        return Ok({ kind: "rejected", reason: "output failed its contract", permanent: false });
      case "fail":
        return Err(MakeError("recoverable_external", "MODEL_UNAVAILABLE", "provider returned 503"));
      case "unknown":
        return Err(MakeError("unknown_external", "TOOL_OUTCOME_UNKNOWN", "connection dropped mid-call"));
      case "hang":
        await new Promise<void>((resolve) => {
          this.held.push(resolve);
        });
        return Ok({ kind: "output", bytes: new TextEncoder().encode("late"), mediaType: "text/plain" });
      case "output":
        return Ok({ kind: "output", bytes: new TextEncoder().encode(JSON.stringify({ attempt: work.attemptId })), mediaType: "application/json" });
    }
  }

  ReleaseAll(): void {
    for (const release of this.held.splice(0)) release();
  }
}

function Must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function Running(scope: TestScope, missionId: string, specs: readonly TaskSpec[], executor: ScriptedExecutor, leaseMs?: number, workerCount?: number) {
  const dir = scope.DataDir("rainbase-driver-");
  const ledger = Must(MissionLedger.Open(join(dir, "rainbase.sqlite")));
  const clock = CreateSystemMonotonicClock(AsProcessIncarnationId("proc-driver"));
  const coordinator = new MissionCoordinator({ ledger, artifacts: new ArtifactStore(join(dir, "artifacts")), clock });
  Must(coordinator.CreateMission(HostMissionInput(missionId, specs, leaseMs, workerCount), HOST_OPERATOR));
  Must(coordinator.LaunchMission(AsMissionId(missionId), HOST_OPERATOR));
  const driver = Must(MissionDriver.Create({ coordinator, clock, executors: [executor], tickIntervalMs: TICK_MS }));
  scope.Defer(async () => {
    executor.ReleaseAll();
    await driver.Stop(POLL_MS);
    ledger.Close();
  });
  return { coordinator, driver, mission: (): Mission => Must(coordinator.InspectMission(AsMissionId(missionId))) };
}

async function Until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + BUDGET_MS;
  while (performance.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.concurrent("Mission driver", { timeout: 30_000 }, () => {
  it("retries an attempt whose output was rejected or whose executor failed, and commits the next one", async (context) => {
    const executor = new ScriptedExecutor({ t1: ["reject", "output"], t2: ["fail", "output"] });
    const run = Running(ScopeOf(context), "m-retry", [{ id: "t1", kind: KIND }, { id: "t2", kind: KIND }], executor);
    run.driver.Start();
    await Until(() => ["t1", "t2"].every((task) => run.mission().tasks[task]?.status === "committed"), "both tasks to commit");
    const mission = run.mission();
    expect(executor.calls).toEqual(["t1-a1", "t1-a2", "t2-a1", "t2-a2"]);
    expect([mission.tasks["t1"]?.committedArtifactId, mission.tasks["t2"]?.committedArtifactId]).toEqual(["t1-a2-output", "t2-a2-output"]);
    expect([mission.attempts["t1-a1"]?.status, mission.attempts["t2-a1"]?.status]).toEqual(["rejected", "rejected"]);
    expect(run.driver.State()).toMatchObject({ status: "running" });
  });

  it("leaves an unknown outcome or a hung executor to lease expiry, then retries under a new fence on a spare worker", async (context) => {
    const executor = new ScriptedExecutor({ t1: ["unknown", "output"], t2: ["hang", "output"] });
    const run = Running(ScopeOf(context), "m-lease", [{ id: "t1", kind: KIND }, { id: "t2", kind: KIND }], executor, SHORT_LEASE_MS, SPARE_WORKERS);
    run.driver.Start();
    await Until(() => ["t1", "t2"].every((task) => run.mission().tasks[task]?.status === "committed"), "both tasks to commit after lease expiry");
    const mission = run.mission();
    expect([mission.tasks["t1"]?.committedArtifactId, mission.tasks["t2"]?.committedArtifactId]).toEqual(["t1-a2-output", "t2-a2-output"]);
    for (const task of ["t1", "t2"]) {
      expect(mission.attempts[`${task}-a2`]?.fence ?? 0).toBeGreaterThan(mission.attempts[`${task}-a1`]?.fence ?? Number.MAX_SAFE_INTEGER);
    }
    expect(Object.values(mission.workers).filter((worker) => worker.status === "lost").map((worker) => worker.workerId).sort()).toEqual(["w-host", "w-host-2"]);
    const unknown = mission.events.filter((event) => event.kind === "scheduler_step_refused" && event.attemptId === "t1-a1");
    expect(unknown.map((event) => event.details)).toEqual([expect.objectContaining({ step: "execute", errorCode: "TOOL_OUTCOME_UNKNOWN" })]);
  });

  it("reports a task kind with no executor once and never starts it", async (context) => {
    const executor = new ScriptedExecutor({});
    const run = Running(ScopeOf(context), "m-orphan", [{ id: "t1", kind: "unheard-of" }], executor);
    run.driver.Start();
    await Until(() => run.mission().tasks["t1"]?.status === "ready", "the task to be promoted");
    await new Promise((resolve) => setTimeout(resolve, TICK_MS * QUIET_TICKS));
    const mission = run.mission();
    const refusals = mission.events.filter((event) => event.kind === "scheduler_step_refused");
    expect(refusals.map((event) => event.details["errorCode"])).toEqual(["NO_EXECUTOR_FOR_TASK_KIND"]);
    expect(Object.keys(mission.attempts)).toEqual([]);
  });

  it("ignores a result that arrives after the driver stopped", async (context) => {
    const executor = new ScriptedExecutor({ t1: ["hang"] });
    const run = Running(ScopeOf(context), "m-stop", [{ id: "t1", kind: KIND }], executor);
    run.driver.Start();
    await Until(() => executor.calls.length === 1, "the attempt to start");
    await run.driver.Stop(POLL_MS);
    executor.ReleaseAll();
    await new Promise((resolve) => setTimeout(resolve, TICK_MS * 4));
    expect(run.driver.State()).toEqual({ status: "stopped" });
    expect(run.mission().tasks["t1"]).toMatchObject({ status: "running", committedArtifactId: null });
  });

  it("refuses a non-positive tick interval and two executors for one task kind", (context) => {
    const scope = ScopeOf(context);
    const dir = scope.DataDir("rainbase-driver-config-");
    const ledger = Must(MissionLedger.Open(join(dir, "rainbase.sqlite")));
    scope.Defer(() => {
      ledger.Close();
    });
    const clock = CreateSystemMonotonicClock(AsProcessIncarnationId("proc-config"));
    const coordinator = new MissionCoordinator({ ledger, artifacts: new ArtifactStore(join(dir, "artifacts")), clock });
    const zero = MissionDriver.Create({ coordinator, clock, executors: [], tickIntervalMs: 0 });
    expect(!zero.ok && zero.error.code).toBe("INVALID_TICK_INTERVAL");
    const twice = MissionDriver.Create({ coordinator, clock, executors: [new ScriptedExecutor({}), new ScriptedExecutor({})], tickIntervalMs: TICK_MS });
    expect(!twice.ok && twice.error.code).toBe("DUPLICATE_TASK_EXECUTOR");
  });
});
