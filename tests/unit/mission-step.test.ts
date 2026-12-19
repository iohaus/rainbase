import { describe, expect, it } from "vitest";
import { PlanMissionStep, REPORT_TASK_KIND, type StepAction } from "../../src/scheduler/mission-step.ts";
import {
  AsAttemptId,
  AsProcessIncarnationId,
  AsTaskId,
  AsWorkerId,
  BeginTaskAttempt,
  MarkTaskReady,
  RejectTaskAttempt,
  SHA256Hex,
  SuspendMission,
  type InitializeMissionInput,
  type Mission,
} from "../../src/state/index.ts";
import { HostMissionInput } from "../support/host-fixtures.ts";
import { Apply, At, COORDINATOR, HUMAN, Launched, RunTask } from "../support/pure-mission.ts";

const W1 = AsTaskId("w1");
const W2 = AsTaskId("w2");
const REPORT = AsTaskId("report");
const LEASE_MS = 2_000;

function Input(withReport: boolean): InitializeMissionInput {
  const specs = [
    { id: "w1", kind: "analysis" },
    { id: "w2", kind: "analysis", dependencies: ["w1"] },
    ...(withReport ? [{ id: "report", kind: REPORT_TASK_KIND, dependencies: ["w1", "w2"] }] : []),
  ];
  return { ...HostMissionInput("m-step", specs, LEASE_MS), initialWorkers: [{ workerId: AsWorkerId("w1"), status: "available", activeAttemptId: null }] };
}

function Plan(mission: Mission, ms: number): readonly StepAction[] {
  const planned = PlanMissionStep(mission, At(ms));
  if (!planned.ok) throw new Error(planned.error.message);
  return planned.value;
}

describe("Mission step planning", () => {
  it("promotes only tasks whose dependencies are committed, and assigns ready tasks attempt ids derived from the ledger", () => {
    const launched = Launched(Input(true));
    expect(Plan(launched, 10)).toEqual([{ kind: "mark_ready", taskId: W1 }]);
    const ready = Apply(MarkTaskReady(launched, W1, COORDINATOR, At(11)));
    expect(Plan(ready, 12)).toEqual([{ kind: "assign", taskId: W1, workerId: "w1", attemptId: "w1-a1" }]);
    const begun = Apply(BeginTaskAttempt(ready, { taskId: W1, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("w1-a1"), leaseDurationMs: LEASE_MS, inputDigest: SHA256Hex("w1") }, COORDINATOR, At(13)));
    const rejected = Apply(RejectTaskAttempt(begun, W1, AsAttemptId("w1-a1"), "contract failed", false, COORDINATOR, At(14)));
    expect(Plan(rejected, 15)).toEqual([{ kind: "assign", taskId: W1, workerId: "w1", attemptId: "w1-a2" }]);
    const first = RunTask(launched, W1, 20);
    expect(Plan(first, 40)).toEqual([{ kind: "mark_ready", taskId: W2 }]);
  });

  it("reclaims a lease once it expires or once the mission belongs to a new process", () => {
    const ready = Apply(MarkTaskReady(Launched(Input(false)), W1, COORDINATOR, At(10)));
    const begun = Apply(BeginTaskAttempt(ready, { taskId: W1, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("w1-a1"), leaseDurationMs: LEASE_MS, inputDigest: SHA256Hex("w1") }, COORDINATOR, At(11)));
    const expiry = (begun.tasks[W1]?.activeLease?.expiresAtMonotonicMs ?? 0);
    expect(Plan(begun, expiry - 1).filter((action) => action.kind === "reclaim_lease")).toEqual([]);
    expect(Plan(begun, expiry)).toContainEqual({ kind: "reclaim_lease", taskId: W1 });
    const restarted: Mission = { ...begun, session: { ...begun.session, incarnationId: AsProcessIncarnationId("proc-next") } };
    expect(Plan(restarted, 20)).toContainEqual({ kind: "reclaim_lease", taskId: W1 });
  });

  it("finalizes only when every required task is committed and a report task has produced the report", () => {
    let withReport = Launched(Input(true));
    withReport = RunTask(RunTask(withReport, W1, 20), W2, 40);
    expect(Plan(withReport, 60).some((action) => action.kind === "finalize")).toBe(false);
    withReport = RunTask(withReport, REPORT, 60);
    expect(Plan(withReport, 80)).toEqual([{ kind: "finalize", reportArtifactId: "x-report" }]);
    const withoutReport = RunTask(RunTask(Launched(Input(false)), W1, 20), W2, 40);
    expect(Plan(withoutReport, 60)).toEqual([]);
  });

  it("plans nothing for a mission that is not running", () => {
    const paused = Apply(SuspendMission(Launched(Input(true)), "operator pause", HUMAN, At(10)));
    expect(Plan(paused, 20)).toEqual([]);
  });
});
