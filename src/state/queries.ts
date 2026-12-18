import type { ArtifactId, PropertyId, TaskId } from "./ids.ts";
import {
  TERMINAL_MISSION_STATUSES,
  TERMINAL_TASK_STATUSES,
  type AttemptRecord,
  type Mission,
  type MissionRevision,
  type RunPolicy,
  type TaskDefinition,
} from "./types.ts";

export function ActiveRevision(mission: Mission): MissionRevision | undefined {
  return mission.revisions[mission.currentRevisionId];
}

export function ActivePolicy(mission: Mission): RunPolicy | undefined {
  const revision = ActiveRevision(mission);
  if (revision === undefined) {
    return undefined;
  }
  return mission.policies[revision.policyId];
}

export function RequiredTaskIds(mission: Mission): readonly TaskId[] {
  return ActiveRevision(mission)?.requiredTaskIds ?? [];
}

export function RequiredPropertyIds(mission: Mission): readonly PropertyId[] {
  return ActiveRevision(mission)?.requiredPropertyIds ?? [];
}

export function IsMissionFinished(mission: Mission): boolean {
  return TERMINAL_MISSION_STATUSES.has(mission.status);
}

export function AreDependenciesCommitted(mission: Mission, taskId: TaskId): boolean {
  const task = mission.tasks[taskId];
  if (task === undefined) {
    return false;
  }
  return task.dependencies.every((depId) => mission.tasks[depId]?.status === "committed");
}

export function AreTaskInputsDurable(mission: Mission, taskId: TaskId): boolean {
  const task = mission.tasks[taskId];
  if (task === undefined) {
    return false;
  }
  return task.inputs.every((input) => {
    const artifact = mission.artifacts[input.artifactId];
    return artifact?.status === "durable" && artifact.digest === input.digest;
  });
}

export function HoldsActiveLease(mission: Mission, taskId: TaskId, attempt: AttemptRecord): boolean {
  const lease = mission.tasks[taskId]?.activeLease;
  if (lease === undefined || lease === null) {
    return false;
  }
  return (
    lease.workerId === attempt.workerId &&
    lease.fence === attempt.fence &&
    lease.incarnationId === mission.session.incarnationId &&
    lease.expiresAtMonotonicMs > mission.session.lastMonotonicMs
  );
}

export function HasDurableTaskResult(mission: Mission, taskId: TaskId): boolean {
  const task = mission.tasks[taskId];
  if (task?.status !== "committed" || task.committedArtifactId === null) {
    return false;
  }
  return mission.artifacts[task.committedArtifactId]?.status === "durable";
}

export function AreAttemptOperationsSettled(mission: Mission, attempt: AttemptRecord): boolean {
  return attempt.externalOperationIds.every((operationId) => {
    const op = mission.externalOperations[operationId];
    return op?.status === "reconciled" || op?.status === "failed";
  });
}

export function AreAttemptOperationsReconciled(mission: Mission, attempt: AttemptRecord): boolean {
  return attempt.externalOperationIds.every((operationId) => {
    return mission.externalOperations[operationId]?.status === "reconciled";
  });
}

export function AreRequiredTasksFinished(mission: Mission): boolean {
  return RequiredTaskIds(mission).every((taskId) => {
    const status = mission.tasks[taskId]?.status;
    return status !== undefined && TERMINAL_TASK_STATUSES.has(status);
  });
}

export function AreRequiredPropertiesResolved(mission: Mission): boolean {
  return RequiredPropertyIds(mission).every((propertyId) => {
    const property = mission.properties[propertyId];
    return property !== undefined && property.status !== "open";
  });
}

export function HasInFlightAttempts(mission: Mission): boolean {
  return Object.values(mission.attempts).some(
    (attempt) => attempt.status === "running" || attempt.status === "output_verified",
  );
}

export function HasUnsettledRequiredOperations(mission: Mission): boolean {
  const requiredSet = new Set<string>(RequiredTaskIds(mission));
  return Object.values(mission.externalOperations).some((op) => {
    if (!requiredSet.has(op.taskId)) {
      return false;
    }
    return op.status !== "reconciled" && op.status !== "failed";
  });
}

export function IsRunningUnattended(mission: Mission): boolean {
  return (
    mission.session.active &&
    (mission.status === "running" || mission.status === "waiting") &&
    !mission.needsHumanDecision
  );
}

export function ContainsDependencyCycle(tasks: Readonly<Record<string, TaskDefinition>>): boolean {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const taskIds = Object.keys(tasks).sort((left, right) => left.localeCompare(right));

  function Visit(taskId: string): boolean {
    if (visiting.has(taskId)) {
      return true;
    }
    if (visited.has(taskId)) {
      return false;
    }
    visiting.add(taskId);
    const task = tasks[taskId];
    if (task !== undefined) {
      for (const depId of task.dependencies) {
        if (Visit(depId)) {
          return true;
        }
      }
    }
    visiting.delete(taskId);
    visited.add(taskId);
    return false;
  }

  for (const taskId of taskIds) {
    if (Visit(taskId)) {
      return true;
    }
  }
  return false;
}

export function TaskAttemptCount(mission: Mission, taskId: TaskId): number {
  let count = 0;
  for (const attempt of Object.values(mission.attempts)) {
    if (attempt.taskId === taskId) {
      count += 1;
    }
  }
  return count;
}

export function IsDurableArtifact(mission: Mission, artifactId: ArtifactId): boolean {
  return mission.artifacts[artifactId]?.status === "durable";
}
