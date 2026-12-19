import {
  AreDependenciesCommitted,
  AreRequiredTasksFinished,
  AreTaskInputsDurable,
  AsAttemptId,
  CheckedAdd,
  Err,
  HasInFlightAttempts,
  MakeError,
  Ok,
  TaskAttemptCount,
  type ArtifactId,
  type AttemptId,
  type ClockReading,
  type Mission,
  type Result,
  type TaskId,
  type WorkerId,
} from "../state/index.ts";
import { SelectNextSchedulableAssignments } from "./task-scheduler.ts";

export const REPORT_TASK_KIND = "mission_report";

export type StepAction =
  | { readonly kind: "mark_ready"; readonly taskId: TaskId }
  | { readonly kind: "reclaim_lease"; readonly taskId: TaskId }
  | { readonly kind: "assign"; readonly taskId: TaskId; readonly workerId: WorkerId; readonly attemptId: AttemptId }
  | { readonly kind: "finalize"; readonly reportArtifactId: ArtifactId };

function NextAttemptId(mission: Mission, taskId: TaskId): Result<AttemptId> {
  const ordinal = CheckedAdd(TaskAttemptCount(mission, taskId), 1, "attempt ordinal");
  if (!ordinal.ok) {
    return ordinal;
  }
  const attemptId = AsAttemptId(`${taskId}-a${String(ordinal.value)}`);
  if (mission.attempts[attemptId] !== undefined) {
    return Err(MakeError("invariant_violation", "ATTEMPT_ID_COLLISION", `Derived attempt id ${attemptId} already exists`));
  }
  return Ok(attemptId);
}

function ReportArtifact(mission: Mission): ArtifactId | null {
  const report = Object.values(mission.tasks)
    .filter((task) => task.kind === REPORT_TASK_KIND && task.status === "committed" && task.committedArtifactId !== null)
    .sort((left, right) => left.taskId.localeCompare(right.taskId))[0];
  return report?.committedArtifactId ?? null;
}

export function PlanMissionStep(mission: Mission, now: ClockReading): Result<readonly StepAction[]> {
  if (mission.status !== "running" || !mission.session.active) {
    return Ok([]);
  }
  const tasks = Object.values(mission.tasks).sort((left, right) => left.taskId.localeCompare(right.taskId));
  const actions: StepAction[] = [];

  for (const task of tasks) {
    if (task.status === "planned" && AreDependenciesCommitted(mission, task.taskId) && AreTaskInputsDurable(mission, task.taskId)) {
      actions.push({ kind: "mark_ready", taskId: task.taskId });
    }
    const lease = task.activeLease;
    if (lease !== null && (now.monotonicMs >= lease.expiresAtMonotonicMs || lease.incarnationId !== mission.session.incarnationId)) {
      actions.push({ kind: "reclaim_lease", taskId: task.taskId });
    }
  }

  for (const assignment of SelectNextSchedulableAssignments(mission)) {
    const attemptId = NextAttemptId(mission, assignment.taskId);
    if (!attemptId.ok) {
      return attemptId;
    }
    actions.push({ kind: "assign", taskId: assignment.taskId, workerId: assignment.workerId, attemptId: attemptId.value });
  }

  if (AreRequiredTasksFinished(mission) && !HasInFlightAttempts(mission)) {
    const reportArtifactId = mission.finalReportArtifactId ?? ReportArtifact(mission);
    if (reportArtifactId !== null) {
      actions.push({ kind: "finalize", reportArtifactId });
    }
  }
  return Ok(actions);
}
