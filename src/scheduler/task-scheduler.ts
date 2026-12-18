import {
  ActivePolicy,
  AreDependenciesCommitted,
  AreTaskInputsDurable,
  CheckRetryBudgetAvailable,
  RequiredTaskIds,
  TaskAttemptCount,
  type Mission,
  type TaskId,
  type WorkerId,
} from "../state/index.ts";

export interface ScheduledAssignment {
  readonly taskId: TaskId;
  readonly workerId: WorkerId;
}

export function SelectNextSchedulableAssignments(
  mission: Mission,
): readonly ScheduledAssignment[] {
  if (mission.status !== "running" || !mission.session.active) {
    return [];
  }
  const policy = ActivePolicy(mission);
  if (policy === undefined) {
    return [];
  }

  const busyCount = Object.values(mission.workers).filter((w) => w.status === "busy").length;
  const freeSlots = Math.max(0, policy.workerLimit - busyCount);
  if (freeSlots === 0) {
    return [];
  }

  const availableWorkers = Object.values(mission.workers)
    .filter((w) => w.status === "available")
    .map((w) => w.workerId)
    .sort((left, right) => left.localeCompare(right));
  if (availableWorkers.length === 0) {
    return [];
  }

  const requiredSet = new Set<string>(RequiredTaskIds(mission));
  const candidateTaskIds = Object.values(mission.tasks)
    .filter((task) => {
      if (task.status !== "ready" && task.status !== "retryable") {
        return false;
      }
      if (!AreDependenciesCommitted(mission, task.taskId) || !AreTaskInputsDurable(mission, task.taskId)) {
        return false;
      }
      return CheckRetryBudgetAvailable(TaskAttemptCount(mission, task.taskId), task.budget, policy).ok;
    })
    .map((task) => task.taskId)
    .sort((left, right) => {
      const leftRequired = requiredSet.has(left) ? 0 : 1;
      const rightRequired = requiredSet.has(right) ? 0 : 1;
      if (leftRequired !== rightRequired) {
        return leftRequired - rightRequired;
      }
      return left.localeCompare(right);
    });

  const assignments: ScheduledAssignment[] = [];
  const limit = Math.min(freeSlots, availableWorkers.length, candidateTaskIds.length);
  for (let i = 0; i < limit; i += 1) {
    const taskId = candidateTaskIds[i];
    const workerId = availableWorkers[i];
    if (taskId !== undefined && workerId !== undefined) {
      assignments.push({ taskId, workerId });
    }
  }
  return assignments;
}
