import { describe, expect, it } from "vitest";
import { ControlClient } from "../../src/client/control-client.ts";
import { AsMissionId } from "../../src/state/index.ts";
import { DEFAULT_RUNTIME, RainbaseHost } from "../../src/host/rainbase-host.ts";
import { REPORT_TASK_KIND } from "../../src/scheduler/mission-step.ts";
import type { AttemptOutcome, AttemptWork, TaskExecutor } from "../../src/host/task-executor.ts";
import { Ok, type Mission, type Result } from "../../src/state/index.ts";
import { HOST_OPERATOR, HostMissionInput } from "../support/host-fixtures.ts";
import { ScopeOf, type TestScope } from "../support/test-scope.ts";

const MISSION_ID = "m-host";
const WORK_KIND = "analysis";
const AUTH_TOKEN = "host-composition-token";
const TICK_MS = 20;
const POLL_MS = 25;
const COMPLETION_BUDGET_MS = 15_000;
const FIRST = "w1";
const SECOND = "w2";
const REPORT = "report";

function Must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function MissionInput() {
  return HostMissionInput(MISSION_ID, [
    { id: FIRST, kind: WORK_KIND },
    { id: SECOND, kind: WORK_KIND, dependencies: [FIRST] },
    { id: REPORT, kind: REPORT_TASK_KIND, dependencies: [FIRST, SECOND] },
  ]);
}

class RecordingExecutor implements TaskExecutor {
  readonly taskKind = WORK_KIND;
  readonly calls: string[] = [];
  private readonly holdTask: string | null;
  private releaseHeld: () => void = () => undefined;

  constructor(holdTask: string | null = null) {
    this.holdTask = holdTask;
  }

  async Execute(work: AttemptWork): Promise<Result<AttemptOutcome>> {
    this.calls.push(`${work.task.taskId}:${work.attemptId}`);
    if (work.task.taskId === this.holdTask) {
      await new Promise<void>((resolve) => {
        this.releaseHeld = resolve;
      });
    }
    return Ok({ kind: "output", bytes: new TextEncoder().encode(JSON.stringify({ task: work.task.taskId, attempt: work.attemptId })), mediaType: "application/json" });
  }

  Release(): void {
    this.releaseHeld();
  }
}

async function StartHost(scope: TestScope, dataDir: string, executor: RecordingExecutor): Promise<RainbaseHost> {
  const host = Must(
    await RainbaseHost.Start({
      dataDir,
      authToken: AUTH_TOKEN,
      operatorId: HOST_OPERATOR.actorId,
      runtime: { ...DEFAULT_RUNTIME, tickIntervalMs: TICK_MS, shutdownGraceMs: 100, executors: () => [executor] },
    }),
  );
  scope.Defer(() => host.Close());
  return host;
}

function Client(host: RainbaseHost): ControlClient {
  return new ControlClient({ socketPath: host.socketPath, authToken: AUTH_TOKEN });
}

async function Until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = performance.now() + COMPLETION_BUDGET_MS;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function Inspect(client: ControlClient): Promise<Mission> {
  const response = await client.Send<Mission>({ action: "mission.inspect", payload: { missionId: AsMissionId(MISSION_ID) } });
  if (!response.ok) throw new Error(response.error.message);
  return response.data;
}

describe.concurrent("Host composition", { timeout: 30_000 }, () => {
  it("runs a started mission to completion through the control boundary alone, executing each task once", async (context) => {
    const scope = ScopeOf(context);
    const executor = new RecordingExecutor();
    const host = await StartHost(scope, scope.DataDir("rainbase-host-run-"), executor);
    const client = Client(host);

    expect((await client.Send({ action: "mission.create", payload: MissionInput() })).ok).toBe(true);
    expect((await client.Send({ action: "mission.start", payload: { missionId: AsMissionId(MISSION_ID) } })).ok).toBe(true);
    await Until(async () => (await Inspect(client)).status === "completed", "mission completion");

    const mission = await Inspect(client);
    expect(executor.calls).toEqual([`${FIRST}:${FIRST}-a1`, `${SECOND}:${SECOND}-a1`]);
    expect([FIRST, SECOND, REPORT].map((taskId) => mission.tasks[taskId]?.status)).toEqual(["committed", "committed", "committed"]);
    expect(mission.finalReportArtifactId).toBe(`${REPORT}-a1-output`);
    expect(mission.events.filter((event) => event.kind === "recovery_limitations" || event.kind === "scheduler_step_refused")).toEqual([]);

    const exported = await client.Send<{ readonly contentUtf8: string }>({ action: "report.export", payload: { missionId: AsMissionId(MISSION_ID) } });
    if (!exported.ok) throw new Error(exported.error.message);
    const report = JSON.parse(exported.data.contentUtf8) as { readonly tasks: readonly { readonly taskId: string; readonly artifactDigest: string | null }[] };
    expect(report.tasks.map((task) => [task.taskId, task.artifactDigest])).toEqual([
      [FIRST, mission.artifacts[`${FIRST}-a1-output`]?.digest],
      [SECOND, mission.artifacts[`${SECOND}-a1-output`]?.digest],
    ]);
    const status = await client.Send<{ readonly scheduler: { readonly status: string } }>({ action: "session.status", payload: { missionId: AsMissionId(MISSION_ID) } });
    expect(status.ok && status.data.scheduler.status).toBe("running");
  });

  it("finishes a mission after the host stops mid-attempt, without re-running committed work", async (context) => {
    const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-host-restart-");
    const stalled = new RecordingExecutor(SECOND);
    scope.Defer(() => {
      stalled.Release();
    });
    const first = await StartHost(scope, dataDir, stalled);
    const firstClient = Client(first);
    expect((await firstClient.Send({ action: "mission.create", payload: MissionInput() })).ok).toBe(true);
    expect((await firstClient.Send({ action: "mission.start", payload: { missionId: AsMissionId(MISSION_ID) } })).ok).toBe(true);
    await Until(() => Promise.resolve(stalled.calls.length === 2), "the second task to start");
    await first.Close();

    const resumed = new RecordingExecutor();
    const second = await StartHost(scope, dataDir, resumed);
    const secondClient = Client(second);
    await Until(async () => (await Inspect(secondClient)).status === "completed", "mission completion after restart");

    const mission = await Inspect(secondClient);
    expect(stalled.calls).toEqual([`${FIRST}:${FIRST}-a1`, `${SECOND}:${SECOND}-a1`]);
    expect(resumed.calls).toEqual([`${SECOND}:${SECOND}-a2`]);
    expect(mission.tasks[FIRST]?.committedArtifactId).toBe(`${FIRST}-a1-output`);
    expect(mission.tasks[SECOND]?.committedArtifactId).toBe(`${SECOND}-a2-output`);
    expect(mission.attempts[`${SECOND}-a1`]?.status).not.toBe("committed");
    expect(second.recoveryReports.map((report) => report.decisions.retryableTaskIds)).toEqual([[SECOND]]);
    expect(mission.events.filter((event) => event.kind === "recovery_limitations")).toEqual([]);
  });
});
