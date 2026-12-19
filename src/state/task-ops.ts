import { AssertSafePositiveInteger, CheckedAdd } from "./arithmetic.ts";
import { CheckRetryBudgetAvailable, CheckTaskBudgetWithinPolicy, ConsumeBudget } from "./budgets.ts";
import type { ClockReading } from "./clock.ts";
import { AppendMissionEvent, BuildMissionEvent, type MissionChange } from "./event-builder.ts";
import type { ArtifactId, AttemptId, Digest, EventId, SpecId, TaskId, WorkerId } from "./ids.ts";
import {
  ActivePolicy,
  AreAttemptOperationsReconciled,
  AreAttemptOperationsSettled,
  AreDependenciesCommitted,
  AreTaskInputsDurable,
  ContainsDependencyCycle,
  HoldsActiveLease,
  TaskAttemptCount,
} from "./queries.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";
import type {
  Actor,
  ArtifactRecord,
  AttemptRecord,
  Mission,
  TaskDefinition,
  TaskLease,
  TaskRecord,
  TaskStatus,
  WorkerRecord,
} from "./types.ts";

export function AddSupportingTasks(
  mission: Mission,
  newTasks: readonly TaskDefinition[],
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const policy = ActivePolicy(mission);
  if (policy === undefined) {
    return Err(MakeError("invariant_violation", "MISSING_POLICY", "Active mission policy is missing"));
  }
  if (mission.status !== "created" && !(mission.status === "running" && policy.allowDynamicPlanning)) {
    return Err(
      MakeError("domain_outcome", "PLANNING_DISABLED", `Supporting tasks cannot be added in status ${mission.status}`),
    );
  }
  if (newTasks.length === 0) {
    return Err(MakeError("invalid_input", "EMPTY_TASK_LIST", "At least one supporting task is required"));
  }

  const committedKeys = new Set<string>();
  for (const task of Object.values(mission.tasks)) {
    if (task.status === "committed") {
      committedKeys.add(task.taskKey);
    }
  }

  const nextTasks: Record<string, TaskRecord> = { ...mission.tasks };
  for (const def of newTasks) {
    if (nextTasks[def.taskId] !== undefined) {
      return Err(MakeError("invalid_input", "DUPLICATE_TASK_ID", `Task ${def.taskId} already exists`));
    }
    if (committedKeys.has(def.taskKey)) {
      return Err(
        MakeError("domain_outcome", "DUPLICATE_COMMITTED_TASK_KEY", `Task ${def.taskId} duplicates a committed task key`),
      );
    }
    if (mission.snapshots[def.snapshotId] === undefined) {
      return Err(MakeError("invalid_input", "UNKNOWN_SNAPSHOT", `Unknown snapshot ${def.snapshotId}`));
    }
    if (def.createdInRevision !== mission.currentRevisionId) {
      return Err(
        MakeError("invalid_input", "TASK_REVISION_MISMATCH", `Task ${def.taskId} must record current revision ${mission.currentRevisionId}`),
      );
    }
    const budgetCheck = CheckTaskBudgetWithinPolicy(def.budget, policy);
    if (!budgetCheck.ok) {
      return budgetCheck;
    }
    nextTasks[def.taskId] = {
      ...def,
      status: "planned",
      fenceCounter: 0,
      activeLease: null,
      committedArtifactId: null,
      blockReason: null,
    };
  }

  for (const def of newTasks) {
    for (const depId of def.dependencies) {
      if (nextTasks[depId] === undefined) {
        return Err(MakeError("invalid_input", "UNDEFINED_DEPENDENCY", `Undefined dependency ${depId}`));
      }
    }
  }
  if (ContainsDependencyCycle(nextTasks)) {
    return Err(MakeError("invalid_input", "CYCLIC_TASK_GRAPH", "Task dependency graph contains a cycle"));
  }

  const nextMission: Mission = { ...mission, tasks: nextTasks };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "supporting_tasks_added",
    causationId,
    previousStatus: mission.status,
    nextStatus: mission.status,
    details: { addedTaskIds: newTasks.map((t) => t.taskId) },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function MarkTaskReady(
  mission: Mission,
  taskId: TaskId,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "running" && mission.status !== "waiting") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot ready task in status ${mission.status}`));
  }
  const task = mission.tasks[taskId];
  if (task?.status !== "planned") {
    return Err(MakeError("domain_outcome", "INVALID_TASK_STATUS", `Task ${taskId} must be planned`));
  }
  if (!AreDependenciesCommitted(mission, taskId)) {
    return Err(MakeError("domain_outcome", "DEPENDENCIES_UNCOMMITTED", `Task ${taskId} has uncommitted dependencies`));
  }
  if (!AreTaskInputsDurable(mission, taskId)) {
    return Err(MakeError("domain_outcome", "INPUTS_NOT_DURABLE", `Task ${taskId} has non-durable inputs`));
  }
  const nextMission: Mission = {
    ...mission,
    tasks: { ...mission.tasks, [taskId]: { ...task, status: "ready" } },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "task_ready",
    taskId,
    causationId,
    previousStatus: "planned",
    nextStatus: "ready",
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ClearTaskBlock(
  mission: Mission,
  taskId: TaskId,
  resolutionBasis: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "running" && mission.status !== "waiting") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot unblock task in status ${mission.status}`));
  }
  const task = mission.tasks[taskId];
  const policy = ActivePolicy(mission);
  if (task === undefined || policy === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_TASK", `Unknown task ${taskId}`));
  }
  if (task.status !== "blocked") {
    return Err(MakeError("domain_outcome", "TASK_NOT_BLOCKED", `Task ${taskId} is not blocked`));
  }
  if (!AreDependenciesCommitted(mission, taskId) || !AreTaskInputsDurable(mission, taskId)) {
    return Err(MakeError("domain_outcome", "TASK_PRECONDITIONS_UNMET", "Dependencies or inputs are not ready"));
  }
  const retryCheck = CheckRetryBudgetAvailable(TaskAttemptCount(mission, taskId), task.budget, policy);
  if (!retryCheck.ok) {
    return retryCheck;
  }
  const hasUnsettled = Object.values(mission.externalOperations).some(
    (op) => op.taskId === taskId && (op.status === "unknown" || op.status === "requested"),
  );
  if (hasUnsettled) {
    return Err(MakeError("unknown_external", "EXTERNAL_OP_UNRECONCILED", `Task ${taskId} still has unresolved operations`));
  }
  const nextMission: Mission = {
    ...mission,
    tasks: {
      ...mission.tasks,
      [taskId]: { ...task, status: "retryable", blockReason: null },
    },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "task_unblocked",
    taskId,
    causationId,
    previousStatus: "blocked",
    nextStatus: "retryable",
    details: { resolutionBasis },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export interface BeginAttemptInput {
  readonly taskId: TaskId;
  readonly workerId: WorkerId;
  readonly attemptId: AttemptId;
  readonly leaseDurationMs: number;
  readonly inputDigest: Digest;
}

export function BeginTaskAttempt(
  mission: Mission,
  input: BeginAttemptInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "running" || !mission.session.active) {
    return Err(MakeError("domain_outcome", "MISSION_NOT_RUNNING", "Mission must be running with an active session"));
  }
  const task = mission.tasks[input.taskId];
  const policy = ActivePolicy(mission);
  if (task === undefined || policy === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_TASK", `Unknown task ${input.taskId}`));
  }
  if (task.status !== "ready" && task.status !== "retryable") {
    return Err(MakeError("domain_outcome", "TASK_NOT_SCHEDULABLE", `Task ${input.taskId} is in status ${task.status}`));
  }
  if (!AreDependenciesCommitted(mission, input.taskId) || !AreTaskInputsDurable(mission, input.taskId)) {
    return Err(MakeError("domain_outcome", "TASK_PRECONDITIONS_UNMET", "Dependencies or inputs are not ready"));
  }
  if (mission.attempts[input.attemptId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_ATTEMPT_ID", `Attempt ${input.attemptId} already exists`));
  }
  const worker = mission.workers[input.workerId];
  if (worker?.status !== "available") {
    return Err(MakeError("domain_outcome", "WORKER_UNAVAILABLE", `Worker ${input.workerId} is not available`));
  }
  const busyWorkers = Object.values(mission.workers).filter((w) => w.status === "busy").length;
  if (busyWorkers >= policy.workerLimit) {
    return Err(MakeError("resource_limit", "WORKER_LIMIT_REACHED", "Policy workerLimit reached"));
  }
  const attemptNumber = CheckRetryBudgetAvailable(TaskAttemptCount(mission, input.taskId), task.budget, policy);
  if (!attemptNumber.ok) {
    return attemptNumber;
  }
  const leaseDur = AssertSafePositiveInteger(input.leaseDurationMs, "leaseDurationMs");
  if (!leaseDur.ok) {
    return leaseDur;
  }
  const clampedDuration = Math.min(leaseDur.value, task.budget.maxDurationMs, policy.taskTimeoutMs);
  const leaseExpiry = CheckedAdd(clock.monotonicMs, clampedDuration, "expiresAtMonotonicMs");
  if (!leaseExpiry.ok) {
    return leaseExpiry;
  }
  const nextFence = CheckedAdd(task.fenceCounter, 1, "taskFence");
  if (!nextFence.ok) {
    return nextFence;
  }

  const lease: TaskLease = {
    workerId: input.workerId,
    fence: nextFence.value,
    expiresAtMonotonicMs: leaseExpiry.value,
    incarnationId: clock.processIncarnation,
  };
  const attempt: AttemptRecord = {
    attemptId: input.attemptId,
    taskId: input.taskId,
    createdInRevision: task.createdInRevision,
    workerId: input.workerId,
    attemptNumber: attemptNumber.value,
    fence: nextFence.value,
    startedAtMonotonicMs: clock.monotonicMs,
    endedAtMonotonicMs: null,
    status: "running",
    inputDigest: input.inputDigest,
    outputArtifactId: null,
    failureReason: null,
    externalOperationIds: [],
  };
  const nextWorker: WorkerRecord = {
    ...worker,
    status: "busy",
    activeAttemptId: input.attemptId,
  };
  const nextMission: Mission = {
    ...mission,
    tasks: {
      ...mission.tasks,
      [input.taskId]: {
        ...task,
        status: "running",
        fenceCounter: nextFence.value,
        activeLease: lease,
      },
    },
    attempts: { ...mission.attempts, [input.attemptId]: attempt },
    workers: { ...mission.workers, [input.workerId]: nextWorker },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "attempt_started",
    taskId: input.taskId,
    attemptId: input.attemptId,
    causationId,
    previousStatus: task.status,
    nextStatus: "running",
    details: { workerId: input.workerId, fence: nextFence.value, expiresAtMonotonicMs: leaseExpiry.value },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ExtendTaskLease(
  mission: Mission,
  taskId: TaskId,
  attemptId: AttemptId,
  extensionMs: number,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const task = mission.tasks[taskId];
  const attempt = mission.attempts[attemptId];
  const policy = ActivePolicy(mission);
  if (task === undefined || attempt === undefined || policy === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", "Unknown task or attempt"));
  }
  if (attempt.taskId !== taskId || attempt.status !== "running") {
    return Err(MakeError("domain_outcome", "ATTEMPT_NOT_RUNNING", "Attempt is not running"));
  }
  if (!HoldsActiveLease(mission, taskId, attempt)) {
    return Err(MakeError("authorization_violation", "STALE_FENCE", "Attempt does not hold active lease"));
  }
  const extCheck = AssertSafePositiveInteger(extensionMs, "extensionMs");
  if (!extCheck.ok) {
    return extCheck;
  }
  const proposedExpiry = CheckedAdd(clock.monotonicMs, extCheck.value, "renewedLeaseExpiry");
  if (!proposedExpiry.ok) {
    return proposedExpiry;
  }
  const taskDeadline = CheckedAdd(attempt.startedAtMonotonicMs, task.budget.maxDurationMs, "taskDeadline");
  if (!taskDeadline.ok) {
    return taskDeadline;
  }
  const upperBound =
    mission.session.deadlineMonotonicMs === null
      ? taskDeadline.value
      : Math.min(taskDeadline.value, mission.session.deadlineMonotonicMs);
  if (proposedExpiry.value > upperBound) {
    return Err(MakeError("resource_limit", "LEASE_EXCEEDS_DEADLINE", "Lease extension exceeds task or mission deadline"));
  }
  const nextLease: TaskLease = {
    workerId: attempt.workerId,
    fence: attempt.fence,
    expiresAtMonotonicMs: proposedExpiry.value,
    incarnationId: mission.session.incarnationId,
  };
  const nextMission: Mission = {
    ...mission,
    tasks: { ...mission.tasks, [taskId]: { ...task, activeLease: nextLease } },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "lease_extended",
    taskId,
    attemptId,
    causationId,
    details: { fence: attempt.fence, expiresAtMonotonicMs: proposedExpiry.value },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export interface RecordStagedArtifactInput {
  readonly artifactId: ArtifactId;
  readonly attemptId: AttemptId;
  readonly digest: Digest;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly specRevision?: SpecId | null;
}

export function RecordStagedArtifact(
  mission: Mission,
  input: RecordStagedArtifactInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const attempt = mission.attempts[input.attemptId];
  const policy = ActivePolicy(mission);
  if (attempt === undefined || policy === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", `Unknown attempt ${input.attemptId}`));
  }
  if (attempt.status !== "running") {
    return Err(MakeError("domain_outcome", "ATTEMPT_NOT_RUNNING", "Only a running attempt can stage an artifact"));
  }
  if (!HoldsActiveLease(mission, attempt.taskId, attempt)) {
    return Err(MakeError("authorization_violation", "STALE_FENCE", "Stale attempt cannot stage an artifact"));
  }
  if (mission.artifacts[input.artifactId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_ARTIFACT_ID", `Artifact ${input.artifactId} already exists`));
  }
  const task = mission.tasks[attempt.taskId];
  if (task === undefined) {
    return Err(MakeError("invariant_violation", "MISSING_TASK", "Attempt references missing task"));
  }
  if (input.sizeBytes < 0 || input.sizeBytes > policy.maxArtifactBytes) {
    return Err(MakeError("resource_limit", "ARTIFACT_SIZE_LIMIT", "Artifact size exceeds policy limit"));
  }
  if (!policy.allowedMediaTypes.includes(input.mediaType)) {
    return Err(MakeError("invalid_input", "DISALLOWED_MEDIA_TYPE", `Media type ${input.mediaType} is disallowed`));
  }
  const nextUsage = ConsumeBudget(mission.budgetUsage, { artifactsCreated: 1 }, policy);
  if (!nextUsage.ok) {
    return nextUsage;
  }

  const artifact: ArtifactRecord = {
    artifactId: input.artifactId,
    createdInRevision: attempt.createdInRevision,
    digest: input.digest,
    mediaType: input.mediaType,
    sizeBytes: input.sizeBytes,
    producerAttemptId: attempt.attemptId,
    taskId: attempt.taskId,
    snapshotId: task.snapshotId,
    specRevision: input.specRevision ?? task.specRevision,
    createdAtUtc: clock.wallClockUtc,
    status: "staged",
  };
  const nextMission: Mission = {
    ...mission,
    artifacts: { ...mission.artifacts, [input.artifactId]: artifact },
    budgetUsage: nextUsage.value,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "artifact_staged",
    taskId: attempt.taskId,
    attemptId: attempt.attemptId,
    causationId,
    outputArtifactIds: [input.artifactId],
    previousStatus: null,
    nextStatus: "staged",
    details: { digest: input.digest, sizeBytes: input.sizeBytes, mediaType: input.mediaType },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function FinalizeArtifact(
  mission: Mission,
  artifactId: ArtifactId,
  verifiedDigest: Digest,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const artifact = mission.artifacts[artifactId];
  if (artifact === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_ARTIFACT", `Unknown artifact ${artifactId}`));
  }
  if (artifact.status !== "staged") {
    return Err(MakeError("domain_outcome", "ARTIFACT_NOT_STAGED", `Artifact ${artifactId} is ${artifact.status}`));
  }
  if (artifact.digest !== verifiedDigest) {
    return Err(
      MakeError("integrity_failure", "ARTIFACT_DIGEST_MISMATCH", "Recomputed digest does not match staged digest", {
        expected: artifact.digest,
        actual: verifiedDigest,
      }),
    );
  }
  if (mission.snapshots[artifact.snapshotId] === undefined) {
    return Err(MakeError("integrity_failure", "UNKNOWN_SNAPSHOT", "Artifact references unknown snapshot"));
  }
  const nextMission: Mission = {
    ...mission,
    artifacts: { ...mission.artifacts, [artifactId]: { ...artifact, status: "durable" } },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "artifact_finalized",
    taskId: artifact.taskId,
    attemptId: artifact.producerAttemptId,
    causationId,
    outputArtifactIds: [artifactId],
    previousStatus: "staged",
    nextStatus: "durable",
    details: { digest: verifiedDigest },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function VerifyAttemptOutput(
  mission: Mission,
  taskId: TaskId,
  attemptId: AttemptId,
  artifactId: ArtifactId,
  acceptancePassed: boolean,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const attempt = mission.attempts[attemptId];
  if (attempt?.taskId !== taskId) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", "Attempt does not exist for task"));
  }
  if (attempt.status !== "running") {
    return Err(MakeError("domain_outcome", "ATTEMPT_NOT_RUNNING", `Attempt ${attemptId} is ${attempt.status}`));
  }
  if (!HoldsActiveLease(mission, taskId, attempt)) {
    return Err(MakeError("authorization_violation", "STALE_FENCE", "Attempt does not hold active lease"));
  }
  const artifact = mission.artifacts[artifactId];
  if (artifact?.status !== "durable" || artifact.producerAttemptId !== attemptId) {
    return Err(
      MakeError("integrity_failure", "ARTIFACT_NOT_DURABLE_OR_UNOWNED", "Artifact must be durable and produced by this attempt"),
    );
  }
  if (!acceptancePassed) {
    return Err(MakeError("domain_outcome", "ACCEPTANCE_FAILED", "Task acceptance rule was not satisfied"));
  }
  if (!AreAttemptOperationsSettled(mission, attempt)) {
    return Err(MakeError("unknown_external", "EXTERNAL_OPS_UNSETTLED", "Attempt has unsettled external operations"));
  }
  const nextMission: Mission = {
    ...mission,
    attempts: {
      ...mission.attempts,
      [attemptId]: {
        ...attempt,
        status: "output_verified",
        outputArtifactId: artifactId,
        endedAtMonotonicMs: clock.monotonicMs,
      },
    },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "attempt_output_verified",
    taskId,
    attemptId,
    causationId,
    outputArtifactIds: [artifactId],
    previousStatus: "running",
    nextStatus: "output_verified",
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function CommitTaskOutcome(
  mission: Mission,
  taskId: TaskId,
  attemptId: AttemptId,
  artifactId: ArtifactId,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const task = mission.tasks[taskId];
  if (task?.status !== "running") {
    return Err(MakeError("domain_outcome", "TASK_NOT_RUNNING", `Task ${taskId} is not running`));
  }
  if (task.committedArtifactId !== null) {
    return Err(MakeError("invariant_violation", "TASK_ALREADY_COMMITTED", `Task ${taskId} already has a committed result`));
  }
  const attempt = mission.attempts[attemptId];
  if (attempt?.taskId !== taskId) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", "Attempt does not belong to task"));
  }
  if (attempt.status !== "output_verified") {
    return Err(MakeError("domain_outcome", "ATTEMPT_OUTPUT_UNVERIFIED", `Attempt must be output_verified, got ${attempt.status}`));
  }
  if (!HoldsActiveLease(mission, taskId, attempt)) {
    return Err(MakeError("authorization_violation", "STALE_FENCE", "Stale attempt cannot commit task"));
  }
  const artifact = mission.artifacts[artifactId];
  if (artifact?.status !== "durable" || artifact.producerAttemptId !== attemptId || attempt.outputArtifactId !== artifactId) {
    return Err(MakeError("integrity_failure", "INVALID_COMMIT_ARTIFACT", "Committed artifact must be durable and bound to attempt"));
  }
  if (!AreAttemptOperationsReconciled(mission, attempt)) {
    return Err(MakeError("unknown_external", "EXTERNAL_OPS_NOT_RECONCILED", "All external operations must be reconciled"));
  }

  const worker = mission.workers[attempt.workerId];
  const nextWorkers: Record<string, WorkerRecord> = { ...mission.workers };
  if (worker?.status === "busy") {
    nextWorkers[attempt.workerId] = { ...worker, status: "available", activeAttemptId: null };
  }
  const nextMission: Mission = {
    ...mission,
    tasks: {
      ...mission.tasks,
      [taskId]: {
        ...task,
        status: "committed",
        activeLease: null,
        committedArtifactId: artifactId,
      },
    },
    attempts: {
      ...mission.attempts,
      [attemptId]: { ...attempt, status: "committed" },
    },
    workers: nextWorkers,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "task_committed",
    taskId,
    attemptId,
    causationId,
    outputArtifactIds: [artifactId],
    previousStatus: "running",
    nextStatus: "committed",
    details: { artifactDigest: artifact.digest, fence: attempt.fence },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RejectTaskAttempt(
  mission: Mission,
  taskId: TaskId,
  attemptId: AttemptId,
  reason: string,
  permanentFailure: boolean,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const task = mission.tasks[taskId];
  const attempt = mission.attempts[attemptId];
  if (task === undefined || attempt?.taskId !== taskId) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", "Attempt does not belong to task"));
  }
  if (task.status !== "running") {
    return Err(MakeError("domain_outcome", "TASK_NOT_RUNNING", `Cannot reject task in status ${task.status}`));
  }
  if ((attempt.status !== "running" && attempt.status !== "output_verified") || !HoldsActiveLease(mission, taskId, attempt)) {
    return Err(MakeError("authorization_violation", "STALE_FENCE", "Only the attempt holding the current lease can be rejected"));
  }
  const nextFence = CheckedAdd(task.fenceCounter, 1, "rejectFence");
  if (!nextFence.ok) {
    return nextFence;
  }
  const nextStatus: TaskStatus = permanentFailure ? "rejected" : "retryable";
  const worker = mission.workers[attempt.workerId];
  const nextWorkers: Record<string, WorkerRecord> = { ...mission.workers };
  if (worker?.status === "busy") {
    nextWorkers[attempt.workerId] = { ...worker, status: "available", activeAttemptId: null };
  }
  const nextMission: Mission = {
    ...mission,
    tasks: {
      ...mission.tasks,
      [taskId]: { ...task, status: nextStatus, fenceCounter: nextFence.value, activeLease: null },
    },
    attempts: {
      ...mission.attempts,
      [attemptId]: {
        ...attempt,
        status: "rejected",
        failureReason: reason,
        endedAtMonotonicMs: clock.monotonicMs,
      },
    },
    workers: nextWorkers,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "task_rejected",
    taskId,
    attemptId,
    causationId,
    previousStatus: "running",
    nextStatus,
    details: { reason, permanentFailure },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function InterruptTaskAttempt(
  mission: Mission,
  taskId: TaskId,
  attemptId: AttemptId,
  reason: string,
  markWorkerLost: boolean,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const task = mission.tasks[taskId];
  const attempt = mission.attempts[attemptId];
  if (task === undefined || attempt?.taskId !== taskId) {
    return Err(MakeError("invalid_input", "UNKNOWN_ATTEMPT", "Attempt does not belong to task"));
  }
  if (attempt.status !== "running" && attempt.status !== "output_verified") {
    return Err(MakeError("domain_outcome", "ATTEMPT_NOT_ACTIVE", `Cannot interrupt attempt in status ${attempt.status}`));
  }
  if (!HoldsActiveLease(mission, taskId, attempt)) {
    return Err(MakeError("authorization_violation", "STALE_FENCE", "Only the attempt holding the current lease can be interrupted"));
  }
  const hasUncertainOp = attempt.externalOperationIds.some((opId) => {
    const op = mission.externalOperations[opId];
    return op?.status === "requested" || op?.status === "unknown";
  });
  const nextFence = CheckedAdd(task.fenceCounter, 1, "interruptFence");
  if (!nextFence.ok) {
    return nextFence;
  }
  const nextStatus: TaskStatus = hasUncertainOp ? "blocked" : "retryable";
  const worker = mission.workers[attempt.workerId];
  const nextWorkers: Record<string, WorkerRecord> = { ...mission.workers };
  if (worker !== undefined) {
    nextWorkers[attempt.workerId] = {
      ...worker,
      status: markWorkerLost ? "lost" : "available",
      activeAttemptId: null,
    };
  }
  const nextMission: Mission = {
    ...mission,
    tasks: {
      ...mission.tasks,
      [taskId]: {
        ...task,
        status: nextStatus,
        fenceCounter: nextFence.value,
        activeLease: null,
        blockReason: hasUncertainOp ? "Interrupted with unresolved external operation" : null,
      },
    },
    attempts: {
      ...mission.attempts,
      [attemptId]: {
        ...attempt,
        status: hasUncertainOp ? "uncertain" : "interrupted",
        failureReason: reason,
        endedAtMonotonicMs: clock.monotonicMs,
      },
    },
    workers: nextWorkers,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "attempt_interrupted",
    taskId,
    attemptId,
    causationId,
    previousStatus: "running",
    nextStatus,
    details: { reason, hasUncertainOp, markWorkerLost },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ReclaimExpiredLease(
  mission: Mission,
  taskId: TaskId,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const task = mission.tasks[taskId];
  if (task?.activeLease === null || task === undefined) {
    return Err(MakeError("domain_outcome", "NO_ACTIVE_LEASE", `Task ${taskId} has no active lease`));
  }
  const lease = task.activeLease;
  if (clock.monotonicMs < lease.expiresAtMonotonicMs && lease.incarnationId === mission.session.incarnationId) {
    return Err(MakeError("domain_outcome", "LEASE_NOT_EXPIRED", `Lease for task ${taskId} has not expired`));
  }
  const nextFence = CheckedAdd(task.fenceCounter, 1, "reclaimFence");
  if (!nextFence.ok) {
    return nextFence;
  }
  const hasUncertainOp = Object.values(mission.externalOperations).some(
    (op) => op.taskId === taskId && (op.status === "requested" || op.status === "unknown"),
  );
  const nextStatus: TaskStatus = hasUncertainOp ? "blocked" : "retryable";
  const worker = mission.workers[lease.workerId];
  const nextWorkers: Record<string, WorkerRecord> = { ...mission.workers };
  if (worker?.status === "busy") {
    nextWorkers[lease.workerId] = { ...worker, status: "lost", activeAttemptId: null };
  }
  const nextMission: Mission = {
    ...mission,
    tasks: {
      ...mission.tasks,
      [taskId]: {
        ...task,
        status: nextStatus,
        fenceCounter: nextFence.value,
        activeLease: null,
        blockReason: hasUncertainOp ? "Lease expired with unresolved external operation" : null,
      },
    },
    workers: nextWorkers,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "lease_expired",
    taskId,
    causationId,
    previousStatus: "running",
    nextStatus,
    details: { expiredFence: lease.fence, newFence: nextFence.value, workerId: lease.workerId },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}
