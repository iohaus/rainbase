import type { MissionCoordinator } from "../coordinator/mission-coordinator.ts";
import { PlanMissionStep, type StepAction } from "../scheduler/mission-step.ts";
import {
  AsArtifactId,
  Err,
  MakeError,
  Ok,
  type Actor,
  type AttemptId,
  type Clock,
  type Mission,
  type MissionId,
  type RainbaseError,
  type Result,
  type TaskId,
  type TaskRecord,
  type WorkerId,
} from "../state/index.ts";
import type { AttemptOutcome, TaskExecutor } from "./task-executor.ts";

const DRIVER_ACTOR: Actor = { actorId: "rainbase-scheduler", role: "coordinator" };
const MISSION_PAGE_SIZE = 100;
const MAX_MISSION_PAGES = 100;
const FATAL_CATEGORIES: ReadonlySet<RainbaseError["category"]> = new Set([
  "integrity_failure",
  "invariant_violation",
  "persistence_failure",
  "arithmetic_error",
]);

export type DriverState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly inFlightAttempts: number }
  | { readonly status: "stopped" }
  | { readonly status: "halted"; readonly error: RainbaseError };

export interface MissionDriverDependencies {
  readonly coordinator: MissionCoordinator;
  readonly clock: Clock;
  readonly executors: readonly TaskExecutor[];
  readonly tickIntervalMs: number;
}

type ExecutorResult = { readonly settled: true; readonly result: Result<AttemptOutcome> } | { readonly settled: false };

function IsFatal(error: RainbaseError): boolean {
  return FATAL_CATEGORIES.has(error.category);
}

async function WithinLease(work: Promise<Result<AttemptOutcome>>, leaseMs: number): Promise<ExecutorResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<ExecutorResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ settled: false });
    }, leaseMs);
  });
  try {
    return await Promise.race([work.then((result): ExecutorResult => ({ settled: true, result })), expiry]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class MissionDriver {
  private readonly coordinator: MissionCoordinator;
  private readonly clock: Clock;
  private readonly executors: ReadonlyMap<string, TaskExecutor>;
  private readonly tickIntervalMs: number;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly reportedUnsupported = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private currentTick: Promise<void> | null = null;
  private state: DriverState = { status: "idle" };

  private constructor(dependencies: MissionDriverDependencies, executors: ReadonlyMap<string, TaskExecutor>) {
    this.coordinator = dependencies.coordinator;
    this.clock = dependencies.clock;
    this.executors = executors;
    this.tickIntervalMs = dependencies.tickIntervalMs;
  }

  static Create(dependencies: MissionDriverDependencies): Result<MissionDriver> {
    if (!Number.isSafeInteger(dependencies.tickIntervalMs) || dependencies.tickIntervalMs <= 0) {
      return Err(MakeError("invalid_input", "INVALID_TICK_INTERVAL", "Scheduler tick interval must be a positive integer"));
    }
    const executors = new Map<string, TaskExecutor>();
    for (const executor of dependencies.executors) {
      if (executors.has(executor.taskKind)) {
        return Err(MakeError("invalid_input", "DUPLICATE_TASK_EXECUTOR", `More than one executor handles task kind ${executor.taskKind}`));
      }
      executors.set(executor.taskKind, executor);
    }
    return Ok(new MissionDriver(dependencies, executors));
  }

  State(): DriverState {
    if (this.state.status === "running") {
      return { status: "running", inFlightAttempts: this.inFlight.size };
    }
    return this.state;
  }

  Start(): void {
    if (this.state.status !== "idle") {
      return;
    }
    this.state = { status: "running", inFlightAttempts: 0 };
    this.ScheduleTick(0);
  }

  async Stop(graceMs: number): Promise<void> {
    if (this.state.status === "running" || this.state.status === "idle") {
      this.state = { status: "stopped" };
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.currentTick !== null) {
      await this.currentTick;
    }
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, graceMs);
    });
    await Promise.race([Promise.allSettled([...this.inFlight.values()]).then(() => undefined), grace]);
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
    }
  }

  private Active(): boolean {
    return this.state.status === "running";
  }

  private Halt(error: RainbaseError): void {
    if (this.state.status === "running") {
      this.state = { status: "halted", error };
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private ScheduleTick(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.currentTick = this.Tick().then(
        () => {
          this.currentTick = null;
          if (this.Active()) {
            this.ScheduleTick(this.tickIntervalMs);
          }
        },
        (reason: unknown) => {
          this.currentTick = null;
          this.Halt(MakeError("invariant_violation", "SCHEDULER_TICK_THREW", reason instanceof Error ? reason.message : String(reason)));
        },
      );
    }, delayMs);
  }

  private Settle(missionId: MissionId, step: string, taskId: TaskId | null, attemptId: AttemptId | null, result: Result<unknown>): boolean {
    if (result.ok) {
      return true;
    }
    if (!this.Active()) {
      return false;
    }
    if (IsFatal(result.error)) {
      this.Halt(result.error);
      return false;
    }
    const audited = this.coordinator.RecordAuditEvent(missionId, DRIVER_ACTOR, "scheduler_step_refused", taskId, attemptId, {
      step,
      errorCategory: result.error.category,
      errorCode: result.error.code,
      message: result.error.message,
    });
    if (!audited.ok && IsFatal(audited.error)) {
      this.Halt(audited.error);
    }
    return false;
  }

  private async Tick(): Promise<void> {
    for (let page = 0; page < MAX_MISSION_PAGES && this.Active(); page += 1) {
      const listed = this.coordinator.ListMissions(MISSION_PAGE_SIZE, page * MISSION_PAGE_SIZE);
      if (!listed.ok) {
        this.Halt(listed.error);
        return;
      }
      for (const summary of listed.value) {
        if (summary.status === "running" && this.Active()) {
          this.DriveMission(summary.missionId);
        }
      }
      if (listed.value.length < MISSION_PAGE_SIZE) {
        return;
      }
    }
    await Promise.resolve();
  }

  private DriveMission(missionId: MissionId): void {
    const elapsed = this.coordinator.RecordElapsedTime(missionId, DRIVER_ACTOR);
    if (!elapsed.ok && IsFatal(elapsed.error)) {
      this.Halt(elapsed.error);
      return;
    }
    const loaded = this.coordinator.InspectMission(missionId);
    if (!loaded.ok) {
      this.Halt(loaded.error);
      return;
    }
    const planned = PlanMissionStep(loaded.value, this.clock.Read());
    if (!planned.ok) {
      this.Halt(planned.error);
      return;
    }
    for (const action of planned.value) {
      if (!this.Active()) {
        return;
      }
      this.Apply(missionId, action);
    }
  }

  private Apply(missionId: MissionId, action: StepAction): void {
    switch (action.kind) {
      case "mark_ready":
        this.Settle(missionId, action.kind, action.taskId, null, this.coordinator.MarkTaskReady(missionId, action.taskId, DRIVER_ACTOR));
        return;
      case "reclaim_lease":
        this.Settle(missionId, action.kind, action.taskId, null, this.coordinator.ReclaimExpiredLease(missionId, action.taskId, DRIVER_ACTOR));
        return;
      case "finalize":
        this.Finalize(missionId, action.reportArtifactId);
        return;
      case "assign":
        this.Assign(missionId, action.taskId, action.workerId, action.attemptId);
        return;
    }
  }

  private Finalize(missionId: MissionId, reportArtifactId: ReturnType<typeof AsArtifactId>): void {
    const mission = this.coordinator.InspectMission(missionId);
    if (!mission.ok) {
      this.Halt(mission.error);
      return;
    }
    if (mission.value.finalReportArtifactId === null) {
      const reported = this.coordinator.SetFinalReport(missionId, reportArtifactId, DRIVER_ACTOR);
      if (!this.Settle(missionId, "set_final_report", null, null, reported)) {
        return;
      }
    }
    this.Settle(missionId, "finalize", null, null, this.coordinator.FinalizeMission(missionId, DRIVER_ACTOR));
  }

  private Assign(missionId: MissionId, taskId: TaskId, workerId: WorkerId, attemptId: AttemptId): void {
    const key = `${missionId}:${taskId}`;
    if (this.inFlight.has(key)) {
      return;
    }
    const mission = this.coordinator.InspectMission(missionId);
    if (!mission.ok) {
      this.Halt(mission.error);
      return;
    }
    const task = mission.value.tasks[taskId];
    if (task === undefined) {
      this.Halt(MakeError("invariant_violation", "PLANNED_TASK_MISSING", `Planned task ${taskId} is not in mission ${missionId}`));
      return;
    }
    const executor = this.executors.get(task.kind);
    if (executor === undefined) {
      if (!this.reportedUnsupported.has(key)) {
        this.reportedUnsupported.add(key);
        this.Settle(missionId, "assign", taskId, null, Err(MakeError("domain_outcome", "NO_EXECUTOR_FOR_TASK_KIND", `No executor handles task kind ${task.kind}`)));
      }
      return;
    }
    const begun = this.coordinator.BeginTaskAttempt(
      missionId,
      { taskId, workerId, attemptId, leaseDurationMs: task.budget.maxDurationMs, inputDigest: task.taskKey },
      DRIVER_ACTOR,
    );
    if (!begun.ok) {
      this.Settle(missionId, "begin_attempt", taskId, attemptId, begun);
      return;
    }
    const run = this.RunAttempt(missionId, task, attemptId, workerId, executor, begun.value.mission)
      .then(
        () => undefined,
        (reason: unknown) => {
          this.Halt(MakeError("invariant_violation", "ATTEMPT_RUN_THREW", reason instanceof Error ? reason.message : String(reason)));
        },
      )
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, run);
  }

  private async RunAttempt(
    missionId: MissionId,
    task: TaskRecord,
    attemptId: AttemptId,
    workerId: WorkerId,
    executor: TaskExecutor,
    mission: Mission,
  ): Promise<void> {
    const outcome = await WithinLease(executor.Execute({ mission, task, attemptId, workerId }), task.budget.maxDurationMs);
    if (!this.Active() || !outcome.settled) {
      return;
    }
    const { result } = outcome;
    if (!result.ok) {
      if (result.error.category === "unknown_external") {
        this.Settle(missionId, "execute", task.taskId, attemptId, result);
        return;
      }
      this.Settle(
        missionId,
        "reject_attempt",
        task.taskId,
        attemptId,
        this.coordinator.RejectTaskAttempt(missionId, task.taskId, attemptId, result.error.message, false, DRIVER_ACTOR),
      );
      return;
    }
    if (result.value.kind === "rejected") {
      this.Settle(
        missionId,
        "reject_attempt",
        task.taskId,
        attemptId,
        this.coordinator.RejectTaskAttempt(missionId, task.taskId, attemptId, result.value.reason, result.value.permanent, DRIVER_ACTOR),
      );
      return;
    }
    const artifactId = AsArtifactId(`${attemptId}-output`);
    const published = this.coordinator.PublishAndFinalizeArtifact(missionId, artifactId, attemptId, result.value.bytes, result.value.mediaType, DRIVER_ACTOR);
    if (!this.Settle(missionId, "publish_output", task.taskId, attemptId, published)) {
      return;
    }
    const verified = this.coordinator.VerifyAttemptOutput(missionId, task.taskId, attemptId, artifactId, true, DRIVER_ACTOR);
    if (!this.Settle(missionId, "verify_output", task.taskId, attemptId, verified)) {
      return;
    }
    this.Settle(missionId, "commit", task.taskId, attemptId, this.coordinator.CommitTaskOutcome(missionId, task.taskId, attemptId, artifactId, DRIVER_ACTOR));
  }
}
