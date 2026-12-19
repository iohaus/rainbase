import { CheckedAdd } from "./arithmetic.ts";
import type { ClockReading } from "./clock.ts";
import { AppendMissionEvent, BuildMissionEvent, type MissionChange } from "./event-builder.ts";
import type { ArtifactId } from "./ids.ts";
import { AreDependenciesCommitted, IsMissionFinished } from "./queries.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";
import type {
  Actor,
  AttemptRecord,
  ExternalOperationRecord,
  Mission,
  TaskRecord,
  WorkerRecord,
} from "./types.ts";

export const ARTIFACT_CHECK_STATUSES = ["verified", "missing", "corrupt"] as const;
export type ArtifactCheckStatus = (typeof ARTIFACT_CHECK_STATUSES)[number];

export interface ArtifactCheck {
  readonly artifactId: ArtifactId;
  readonly status: ArtifactCheckStatus;
}

export interface RecoveryObservations {
  readonly artifactChecks: readonly ArtifactCheck[];
}

export interface ArtifactProblem {
  readonly artifactId: string;
  readonly status: ArtifactCheckStatus | "unverified";
}

export interface RecoveryDecisions {
  readonly priorIncarnationId: string;
  readonly newIncarnationId: string;
  readonly committedTaskIds: readonly string[];
  readonly invalidatedLeaseTaskIds: readonly string[];
  readonly restoredWorkerIds: readonly string[];
  readonly interruptedAttemptIds: readonly string[];
  readonly uncertainAttemptIds: readonly string[];
  readonly retryableTaskIds: readonly string[];
  readonly blockedTaskIds: readonly string[];
  readonly newlyUnknownOperationIds: readonly string[];
  readonly unresolvedOperationIds: readonly string[];
  readonly reenterableChangeIds: readonly string[];
  readonly revalidatableChangeIds: readonly string[];
  readonly readyTaskIds: readonly string[];
  readonly artifactsVerified: number;
  readonly artifactProblems: readonly ArtifactProblem[];
  readonly missionBlocked: boolean;
}

const INTERRUPTED_OPERATION_NOTE = "Process stopped while the operation was in flight; outcome not established";
export const UNCERTAIN_TASK_REASON = "Unresolved external operation after process restart";
const ARTIFACT_INTEGRITY_REASON = "Recovery found durable artifacts that are missing, corrupt or unverified";

function Sorted(values: Iterable<string>): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function CheckArtifacts(mission: Mission, observations: RecoveryObservations): { readonly verified: number; readonly problems: ArtifactProblem[] } {
  const byId = new Map<string, ArtifactCheckStatus>();
  for (const check of observations.artifactChecks) {
    const previous = byId.get(check.artifactId);
    byId.set(check.artifactId, previous === undefined || previous === "verified" ? check.status : previous);
  }
  let verified = 0;
  const problems: ArtifactProblem[] = [];
  for (const artifact of Object.values(mission.artifacts)) {
    if (artifact.status !== "durable") {
      continue;
    }
    const status = byId.get(artifact.artifactId);
    if (status === "verified") {
      verified += 1;
    } else {
      problems.push({ artifactId: artifact.artifactId, status: status ?? "unverified" });
    }
  }
  return { verified, problems: problems.sort((left, right) => left.artifactId.localeCompare(right.artifactId)) };
}

export function RecoverMission(
  mission: Mission,
  observations: RecoveryObservations,
  actor: Actor,
  newClock: ClockReading,
): Result<MissionChange & { readonly decisions: RecoveryDecisions }> {
  if (actor.role !== "coordinator") {
    return Err(MakeError("authorization_violation", "COORDINATOR_REQUIRED", "Only the coordinator can recover a mission"));
  }
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_FINISHED", `Mission is ${mission.status}`));
  }
  if (newClock.processIncarnation === mission.session.incarnationId) {
    return Err(MakeError("invariant_violation", "REUSED_INCARNATION", "Recovery requires a fresh process incarnation ID"));
  }

  const nextTasks: Record<string, TaskRecord> = {};
  const invalidatedLeases: string[] = [];
  for (const [taskId, task] of Object.entries(mission.tasks)) {
    let nextFence = task.fenceCounter;
    if (task.activeLease !== null) {
      const bumped = CheckedAdd(task.fenceCounter, 1, "recoveryFenceBump");
      if (!bumped.ok) {
        return bumped;
      }
      nextFence = bumped.value;
      invalidatedLeases.push(taskId);
    }
    nextTasks[taskId] = { ...task, fenceCounter: nextFence, activeLease: null };
  }

  const nextOperations: Record<string, ExternalOperationRecord> = { ...mission.externalOperations };
  const newlyUnknown: string[] = [];
  for (const [operationId, operation] of Object.entries(mission.externalOperations)) {
    if (operation.status === "requested") {
      nextOperations[operationId] = { ...operation, status: "unknown", note: INTERRUPTED_OPERATION_NOTE };
      newlyUnknown.push(operationId);
    }
  }

  const nextAttempts: Record<string, AttemptRecord> = { ...mission.attempts };
  const interrupted: string[] = [];
  const uncertain: string[] = [];
  const retryable: string[] = [];
  const blocked: string[] = [];
  for (const [attemptId, attempt] of Object.entries(mission.attempts)) {
    if (attempt.status !== "running" && attempt.status !== "output_verified") {
      continue;
    }
    const hasUncertainOp = attempt.externalOperationIds.some((operationId) => nextOperations[operationId]?.status === "unknown");
    nextAttempts[attemptId] = {
      ...attempt,
      status: hasUncertainOp ? "uncertain" : "interrupted",
      endedAtMonotonicMs: newClock.monotonicMs,
    };
    (hasUncertainOp ? uncertain : interrupted).push(attemptId);
    const task = nextTasks[attempt.taskId];
    if (task?.status === "running") {
      if (hasUncertainOp) {
        nextTasks[attempt.taskId] = { ...task, status: "blocked", blockReason: UNCERTAIN_TASK_REASON };
        blocked.push(attempt.taskId);
      } else {
        nextTasks[attempt.taskId] = { ...task, status: "retryable" };
        retryable.push(attempt.taskId);
      }
    }
  }

  const nextWorkers: Record<string, WorkerRecord> = {};
  const restoredWorkers: string[] = [];
  for (const [workerId, worker] of Object.entries(mission.workers)) {
    const restore = worker.status === "busy" || worker.status === "lost";
    if (restore) {
      restoredWorkers.push(workerId);
    }
    nextWorkers[workerId] = { ...worker, status: restore ? "available" : worker.status, activeAttemptId: null };
  }

  const artifacts = CheckArtifacts(mission, observations);
  const missionBlocked = artifacts.problems.length > 0 && mission.status !== "created";
  const provisional: Mission = {
    ...mission,
    status: missionBlocked ? "blocked" : mission.status,
    blockReason: missionBlocked ? ARTIFACT_INTEGRITY_REASON : mission.blockReason,
    tasks: nextTasks,
    attempts: nextAttempts,
    workers: nextWorkers,
    externalOperations: nextOperations,
    session: {
      ...mission.session,
      active: true,
      incarnationId: newClock.processIncarnation,
      clockSource: newClock.clockSource,
      lastMonotonicMs: newClock.monotonicMs,
      continuousActiveMs: 0,
    },
  };

  const decisions: RecoveryDecisions = {
    priorIncarnationId: mission.session.incarnationId,
    newIncarnationId: newClock.processIncarnation,
    committedTaskIds: Sorted(Object.values(nextTasks).filter((task) => task.status === "committed").map((task) => task.taskId)),
    invalidatedLeaseTaskIds: Sorted(invalidatedLeases),
    restoredWorkerIds: Sorted(restoredWorkers),
    interruptedAttemptIds: Sorted(interrupted),
    uncertainAttemptIds: Sorted(uncertain),
    retryableTaskIds: Sorted(retryable),
    blockedTaskIds: Sorted(blocked),
    newlyUnknownOperationIds: Sorted(newlyUnknown),
    unresolvedOperationIds: Sorted(
      Object.values(nextOperations)
        .filter((operation) => operation.status === "unknown")
        .map((operation) => operation.operationId),
    ),
    reenterableChangeIds: Sorted(
      Object.values(mission.changes)
        .filter((change) => change.status === "executing" && change.candidate === null)
        .map((change) => change.changeId),
    ),
    revalidatableChangeIds: Sorted(
      Object.values(mission.changes)
        .filter((change) => change.status === "validating")
        .map((change) => change.changeId),
    ),
    readyTaskIds: Sorted(
      Object.values(nextTasks)
        .filter((task) => (task.status === "ready" || task.status === "retryable") && AreDependenciesCommitted(provisional, task.taskId))
        .map((task) => task.taskId),
    ),
    artifactsVerified: artifacts.verified,
    artifactProblems: artifacts.problems,
    missionBlocked,
  };

  const event = BuildMissionEvent(provisional, actor, newClock, {
    kind: "mission_recovered",
    previousStatus: mission.status,
    nextStatus: provisional.status,
    details: { ...decisions },
  });
  if (!event.ok) {
    return event;
  }
  return Ok({ ...AppendMissionEvent(provisional, event.value), decisions });
}
