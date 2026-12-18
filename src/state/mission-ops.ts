import { CheckedAdd } from "./arithmetic.ts";
import { CheckTaskBudgetWithinPolicy, ValidatePolicy } from "./budgets.ts";
import { ComputeMonotonicDeltaMs, type ClockReading } from "./clock.ts";
import { AppendMissionEvent, BuildMissionEvent, type MissionChange } from "./event-builder.ts";
import type { EventId, MissionId } from "./ids.ts";
import {
  ActivePolicy,
  ActiveRevision,
  AreRequiredPropertiesResolved,
  AreRequiredTasksFinished,
  ContainsDependencyCycle,
  HasInFlightAttempts,
  HasUnsettledRequiredOperations,
  IsDurableArtifact,
  IsMissionFinished,
  RequiredTaskIds,
} from "./queries.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";
import {
  TERMINAL_TASK_STATUSES,
  type Actor,
  type ArtifactRecord,
  type AttemptRecord,
  type Mission,
  type MissionRevision,
  type PredecessorReference,
  type PropertyRecord,
  type RunPolicy,
  type SourceSnapshot,
  type SpecificationRecord,
  type TaskDefinition,
  type TaskRecord,
  type WaitDependency,
  type WorkerRecord,
} from "./types.ts";

export interface InitializeMissionInput {
  readonly missionId: MissionId;
  readonly initialRevision: MissionRevision;
  readonly policy: RunPolicy;
  readonly initialSnapshot: SourceSnapshot;
  readonly initialTasks: readonly TaskDefinition[];
  readonly initialSpecifications: readonly SpecificationRecord[];
  readonly initialProperties: readonly PropertyRecord[];
  readonly initialWorkers: readonly WorkerRecord[];
  readonly importedArtifacts?: readonly ArtifactRecord[];
  readonly predecessor?: PredecessorReference | null;
  readonly needsHumanDecision?: boolean;
}

export function InitializeMission(
  input: InitializeMissionInput,
  actor: Actor,
  clock: ClockReading,
): Result<MissionChange> {
  if (input.initialRevision.missionId !== input.missionId) {
    return Err(MakeError("invalid_input", "REVISION_MISSION_MISMATCH", "Initial revision missionId mismatch"));
  }
  if (input.initialRevision.parentRevisionId !== null) {
    return Err(MakeError("invalid_input", "INITIAL_REVISION_HAS_PARENT", "Initial revision cannot have a parent"));
  }
  if (input.initialRevision.policyId !== input.policy.policyId) {
    return Err(MakeError("invalid_input", "POLICY_MISMATCH", "Initial revision policyId does not match policy"));
  }
  const policyValid = ValidatePolicy(input.policy);
  if (!policyValid.ok) {
    return policyValid;
  }

  const tasksMap: Record<string, TaskRecord> = {};
  for (const def of input.initialTasks) {
    if (tasksMap[def.taskId] !== undefined) {
      return Err(MakeError("invalid_input", "DUPLICATE_TASK_ID", `Duplicate task ID: ${def.taskId}`));
    }
    if (def.createdInRevision !== input.initialRevision.revisionId) {
      return Err(
        MakeError(
          "invalid_input",
          "TASK_REVISION_MISMATCH",
          `Initial task ${def.taskId} createdInRevision must match initial revision`,
        ),
      );
    }
    if (def.snapshotId !== input.initialSnapshot.snapshotId) {
      return Err(
        MakeError("invalid_input", "UNKNOWN_SNAPSHOT", `Task ${def.taskId} references unknown snapshot ${def.snapshotId}`),
      );
    }
    const budgetCheck = CheckTaskBudgetWithinPolicy(def.budget, input.policy);
    if (!budgetCheck.ok) {
      return budgetCheck;
    }
    tasksMap[def.taskId] = {
      ...def,
      status: "planned",
      fenceCounter: 0,
      activeLease: null,
      committedArtifactId: null,
      blockReason: null,
    };
  }

  for (const def of input.initialTasks) {
    for (const depId of def.dependencies) {
      if (tasksMap[depId] === undefined) {
        return Err(
          MakeError("invalid_input", "UNDEFINED_DEPENDENCY", `Task ${def.taskId} depends on undefined task ${depId}`),
        );
      }
    }
  }
  if (ContainsDependencyCycle(tasksMap)) {
    return Err(MakeError("invalid_input", "CYCLIC_TASK_GRAPH", "Initial task dependency graph contains a cycle"));
  }

  for (const reqTaskId of input.initialRevision.requiredTaskIds) {
    if (tasksMap[reqTaskId] === undefined) {
      return Err(
        MakeError("invalid_input", "UNDEFINED_REQUIRED_TASK", `Required task ${reqTaskId} is not defined`),
      );
    }
  }

  const propertiesMap: Record<string, PropertyRecord> = {};
  for (const prop of input.initialProperties) {
    if (propertiesMap[prop.propertyId] !== undefined) {
      return Err(MakeError("invalid_input", "DUPLICATE_PROPERTY_ID", `Duplicate property ID: ${prop.propertyId}`));
    }
    if (prop.createdInRevision !== input.initialRevision.revisionId) {
      return Err(
        MakeError("invalid_input", "PROPERTY_REVISION_MISMATCH", `Property ${prop.propertyId} revision mismatch`),
      );
    }
    if (prop.status === "supported") {
      return Err(
        MakeError("invalid_input", "UNSUPPORTED_INITIAL_STATUS", `Property ${prop.propertyId} cannot start supported`),
      );
    }
    propertiesMap[prop.propertyId] = prop;
  }
  for (const reqPropId of input.initialRevision.requiredPropertyIds) {
    if (propertiesMap[reqPropId] === undefined) {
      return Err(
        MakeError("invalid_input", "UNDEFINED_REQUIRED_PROPERTY", `Required property ${reqPropId} is not defined`),
      );
    }
  }

  const specsMap: Record<string, SpecificationRecord> = {};
  for (const spec of input.initialSpecifications) {
    if (specsMap[spec.specId] !== undefined) {
      return Err(MakeError("invalid_input", "DUPLICATE_SPEC_ID", `Duplicate spec ID: ${spec.specId}`));
    }
    specsMap[spec.specId] = spec;
  }

  const artifactsMap: Record<string, ArtifactRecord> = {};
  for (const artifact of input.importedArtifacts ?? []) {
    if (artifact.status !== "durable") {
      return Err(
        MakeError("invalid_input", "IMPORTED_ARTIFACT_NOT_DURABLE", `Imported artifact ${artifact.artifactId} must be durable`),
      );
    }
    artifactsMap[artifact.artifactId] = artifact;
  }

  const workersMap: Record<string, WorkerRecord> = {};
  for (const worker of input.initialWorkers) {
    workersMap[worker.workerId] = worker;
  }

  const mission: Mission = {
    missionId: input.missionId,
    status: "created",
    predecessor: input.predecessor ?? null,
    currentRevisionId: input.initialRevision.revisionId,
    revisions: { [input.initialRevision.revisionId]: input.initialRevision },
    policies: { [input.policy.policyId]: input.policy },
    snapshots: { [input.initialSnapshot.snapshotId]: input.initialSnapshot },
    tasks: tasksMap,
    attempts: {},
    workers: workersMap,
    artifacts: artifactsMap,
    specifications: specsMap,
    properties: propertiesMap,
    approvalRequests: {},
    approvals: {},
    approvalConsumptions: [],
    approvalRevocations: [],
    verifications: {},
    findings: {},
    changes: {},
    externalOperations: {},
    events: [],
    session: {
      active: true,
      incarnationId: clock.processIncarnation,
      clockSource: clock.clockSource,
      lastMonotonicMs: clock.monotonicMs,
      continuousActiveMs: 0,
      totalElapsedMs: 0,
      deadlineMonotonicMs: null,
    },
    waitingOn: null,
    blockReason: null,
    needsHumanDecision: input.needsHumanDecision ?? false,
    finalReportArtifactId: null,
    budgetUsage: {
      tokensUsed: 0,
      artifactsCreated: 0,
      delegationsCreated: 0,
    },
  };

  const eventResult = BuildMissionEvent(mission, actor, clock, {
    kind: "mission_created",
    previousStatus: null,
    nextStatus: "created",
    details: {
      revisionId: input.initialRevision.revisionId,
      snapshotId: input.initialSnapshot.snapshotId,
      predecessorMissionId: input.predecessor?.predecessorMissionId ?? null,
    },
  });
  if (!eventResult.ok) {
    return eventResult;
  }
  return Ok(AppendMissionEvent(mission, eventResult.value));
}

export function ForkSuccessorMission(
  predecessor: Mission,
  input: Omit<InitializeMissionInput, "predecessor">,
  basis: string,
  actor: Actor,
  clock: ClockReading,
): Result<MissionChange> {
  if (!IsMissionFinished(predecessor)) {
    return Err(
      MakeError(
        "domain_outcome",
        "PREDECESSOR_NOT_TERMINAL",
        `Predecessor mission ${predecessor.missionId} must be finished before forking a successor`,
      ),
    );
  }
  const importedIds = (input.importedArtifacts ?? []).map((artifact) => artifact.artifactId);
  for (const artifactId of importedIds) {
    if (predecessor.artifacts[artifactId]?.status !== "durable") {
      return Err(
        MakeError(
          "integrity_failure",
          "IMPORTED_ARTIFACT_NOT_IN_PREDECESSOR",
          `Artifact ${artifactId} is not a durable artifact in predecessor mission`,
        ),
      );
    }
  }
  return InitializeMission(
    {
      ...input,
      predecessor: {
        predecessorMissionId: predecessor.missionId,
        importedArtifactIds: importedIds,
        basis,
      },
    },
    actor,
    clock,
  );
}

export function LaunchMission(
  mission: Mission,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "created") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot launch mission in status ${mission.status}`));
  }
  if (!mission.session.active) {
    return Err(MakeError("domain_outcome", "SESSION_INACTIVE", "Cannot launch mission while session is inactive"));
  }
  const revision = ActiveRevision(mission);
  const policy = ActivePolicy(mission);
  if (revision === undefined || policy === undefined) {
    return Err(MakeError("invariant_violation", "MISSING_REVISION_OR_POLICY", "Active revision or policy is missing"));
  }
  const deadline = CheckedAdd(clock.monotonicMs, policy.missionDeadlineMs, "deadlineMonotonicMs");
  if (!deadline.ok) {
    return deadline;
  }
  const pendingBlockingDecision = Object.values(mission.approvalRequests).some((req) => {
    if (!req.blocking) {
      return false;
    }
    return !Object.values(mission.approvals).some((decision) => decision.requestId === req.requestId);
  });
  const nextMission: Mission = {
    ...mission,
    status: "running",
    needsHumanDecision: pendingBlockingDecision,
    session: {
      ...mission.session,
      deadlineMonotonicMs: deadline.value,
    },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_launched",
    causationId,
    previousStatus: "created",
    nextStatus: "running",
    details: { deadlineMonotonicMs: deadline.value },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function MarkMissionWaiting(
  mission: Mission,
  dependency: WaitDependency,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "running") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot enter waiting from ${mission.status}`));
  }
  if (dependency.dependencyId.trim().length === 0 || dependency.source.trim().length === 0) {
    return Err(MakeError("invalid_input", "INVALID_WAIT_DEPENDENCY", "Waiting requires dependencyId and source"));
  }
  const reqIds = RequiredTaskIds(mission);
  const hasOpenRequired = reqIds.some((tid) => {
    const status = mission.tasks[tid]?.status;
    return status !== undefined && !TERMINAL_TASK_STATUSES.has(status);
  });
  if (!hasOpenRequired) {
    return Err(MakeError("domain_outcome", "NO_OPEN_REQUIRED_TASK", "Cannot wait without an open required task"));
  }
  const hasReadyRequired = reqIds.some((tid) => {
    const status = mission.tasks[tid]?.status;
    return status === "ready" || status === "retryable";
  });
  if (hasReadyRequired) {
    return Err(MakeError("domain_outcome", "READY_TASK_EXISTS", "Cannot wait while a required task is schedulable"));
  }
  const nextMission: Mission = {
    ...mission,
    status: "waiting",
    waitingOn: dependency,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_waiting",
    causationId,
    previousStatus: "running",
    nextStatus: "waiting",
    details: {
      dependencyId: dependency.dependencyId,
      source: dependency.source,
      nextCheckMonotonicMs: dependency.nextCheckMonotonicMs,
    },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ResumeFromWaiting(
  mission: Mission,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "waiting") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot resume from waiting in status ${mission.status}`));
  }
  const nextMission: Mission = {
    ...mission,
    status: "running",
    waitingOn: null,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_resumed_from_waiting",
    causationId,
    previousStatus: "waiting",
    nextStatus: "running",
    details: { reason },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function SuspendMission(
  mission: Mission,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "running" && mission.status !== "waiting") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot pause mission in status ${mission.status}`));
  }
  const previous = mission.status;
  const nextMission: Mission = {
    ...mission,
    status: "paused",
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_paused",
    causationId,
    previousStatus: previous,
    nextStatus: "paused",
    details: { reason },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ContinueMission(
  mission: Mission,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "paused") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot resume mission in status ${mission.status}`));
  }
  const nextStatus = mission.waitingOn !== null ? "waiting" : "running";
  const nextMission: Mission = {
    ...mission,
    status: nextStatus,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_resumed",
    causationId,
    previousStatus: "paused",
    nextStatus,
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function HaltMissionBlocked(
  mission: Mission,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (IsMissionFinished(mission) || mission.status === "created") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot block mission in status ${mission.status}`));
  }
  const previous = mission.status;
  const nextMission: Mission = {
    ...mission,
    status: "blocked",
    blockReason: reason,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_blocked",
    causationId,
    previousStatus: previous,
    nextStatus: "blocked",
    details: { reason },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ClearMissionBlock(
  mission: Mission,
  resolutionBasis: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "blocked") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot unblock mission in status ${mission.status}`));
  }
  if (mission.needsHumanDecision) {
    return Err(
      MakeError("authorization_violation", "HUMAN_DECISION_PENDING", "Cannot unblock mission while a blocking human decision is pending"),
    );
  }
  const nextStatus = mission.waitingOn !== null ? "waiting" : "running";
  const nextMission: Mission = {
    ...mission,
    status: nextStatus,
    blockReason: null,
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_unblocked",
    causationId,
    previousStatus: "blocked",
    nextStatus,
    details: { resolutionBasis },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function FinalizeMission(
  mission: Mission,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (mission.status !== "running") {
    return Err(MakeError("domain_outcome", "INVALID_MISSION_STATUS", `Cannot finalize mission from status ${mission.status}`));
  }
  if (!AreRequiredTasksFinished(mission)) {
    return Err(MakeError("domain_outcome", "REQUIRED_TASKS_INCOMPLETE", "All required tasks must be finished"));
  }
  if (!AreRequiredPropertiesResolved(mission)) {
    return Err(MakeError("domain_outcome", "PROPERTIES_UNRESOLVED", "All required properties must be accounted for"));
  }
  if (HasInFlightAttempts(mission)) {
    return Err(MakeError("domain_outcome", "ATTEMPTS_IN_FLIGHT", "Cannot finalize mission with in-flight attempts"));
  }
  if (HasUnsettledRequiredOperations(mission)) {
    return Err(MakeError("domain_outcome", "UNSETTLED_EXTERNAL_OPERATIONS", "Cannot finalize mission with unsettled required operations"));
  }
  if (mission.finalReportArtifactId === null || !IsDurableArtifact(mission, mission.finalReportArtifactId)) {
    return Err(MakeError("domain_outcome", "MISSING_FINAL_REPORT", "Cannot finalize mission without a durable final report"));
  }
  const nextMission: Mission = {
    ...mission,
    status: "completed",
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_completed",
    causationId,
    outputArtifactIds: [mission.finalReportArtifactId],
    previousStatus: "running",
    nextStatus: "completed",
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function FailMission(
  mission: Mission,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_ALREADY_FINISHED", `Mission is already finished (${mission.status})`));
  }
  const previous = mission.status;
  const nextMission: Mission = {
    ...mission,
    status: "failed",
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_failed",
    causationId,
    previousStatus: previous,
    nextStatus: "failed",
    details: { reason },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function CancelMission(
  mission: Mission,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_ALREADY_FINISHED", `Mission is already finished (${mission.status})`));
  }
  const previous = mission.status;
  const nextMission: Mission = {
    ...mission,
    status: "cancelled",
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "mission_cancelled",
    causationId,
    previousStatus: previous,
    nextStatus: "cancelled",
    details: { reason },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RecordElapsedTime(
  mission: Mission,
  actor: Actor,
  clock: ClockReading,
): Result<MissionChange> {
  if (!mission.session.active) {
    return Err(MakeError("domain_outcome", "SESSION_INACTIVE", "Cannot advance elapsed time while session is inactive"));
  }
  const delta = ComputeMonotonicDeltaMs(
    mission.session.lastMonotonicMs,
    clock.monotonicMs,
    mission.session.incarnationId,
    clock.processIncarnation,
    mission.session.clockSource,
    clock.clockSource,
  );
  if (!delta.ok) {
    return delta;
  }
  if (delta.value === 0) {
    return Err(MakeError("domain_outcome", "NO_MONOTONIC_ADVANCE", "Monotonic clock reading did not advance"));
  }
  const nextContinuous = CheckedAdd(mission.session.continuousActiveMs, delta.value, "continuousActiveMs");
  if (!nextContinuous.ok) {
    return nextContinuous;
  }
  const nextTotal = CheckedAdd(mission.session.totalElapsedMs, delta.value, "totalElapsedMs");
  if (!nextTotal.ok) {
    return nextTotal;
  }
  const nextMission: Mission = {
    ...mission,
    session: {
      ...mission.session,
      lastMonotonicMs: clock.monotonicMs,
      continuousActiveMs: nextContinuous.value,
      totalElapsedMs: nextTotal.value,
    },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind: "elapsed_time_recorded",
    previousStatus: mission.status,
    nextStatus: mission.status,
    details: {
      deltaMs: delta.value,
      continuousActiveMs: nextContinuous.value,
      totalElapsedMs: nextTotal.value,
    },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function RecoverMissionSession(
  mission: Mission,
  actor: Actor,
  newClock: ClockReading,
): Result<MissionChange> {
  if (newClock.processIncarnation === mission.session.incarnationId) {
    return Err(
      MakeError("invariant_violation", "REUSED_INCARNATION", "Recovery requires a fresh process incarnation ID"),
    );
  }

  const nextTasks: Record<string, TaskRecord> = {};
  const nextAttempts: Record<string, AttemptRecord> = { ...mission.attempts };
  const nextWorkers: Record<string, WorkerRecord> = {};

  for (const [taskId, task] of Object.entries(mission.tasks)) {
    let nextFence = task.fenceCounter;
    if (task.activeLease !== null) {
      const bumped = CheckedAdd(task.fenceCounter, 1, "recoveryFenceBump");
      if (!bumped.ok) {
        return bumped;
      }
      nextFence = bumped.value;
    }
    nextTasks[taskId] = {
      ...task,
      fenceCounter: nextFence,
      activeLease: null,
    };
  }

  for (const [attemptId, attempt] of Object.entries(mission.attempts)) {
    if (attempt.status === "running" || attempt.status === "output_verified") {
      const hasUncertainOp = attempt.externalOperationIds.some((opId) => {
        const op = mission.externalOperations[opId];
        return op?.status === "requested" || op?.status === "unknown";
      });
      nextAttempts[attemptId] = {
        ...attempt,
        status: hasUncertainOp ? "uncertain" : "interrupted",
        endedAtMonotonicMs: newClock.monotonicMs,
      };
      const task = nextTasks[attempt.taskId];
      if (task?.status === "running") {
        nextTasks[attempt.taskId] = hasUncertainOp
          ? {
              ...task,
              status: "blocked",
              blockReason: "Unresolved external operation after session interruption",
            }
          : {
              ...task,
              status: "retryable",
            };
      }
    }
  }

  for (const [workerId, worker] of Object.entries(mission.workers)) {
    nextWorkers[workerId] = {
      ...worker,
      status: worker.status === "busy" ? "lost" : worker.status,
      activeAttemptId: null,
    };
  }

  const nextMission: Mission = {
    ...mission,
    tasks: nextTasks,
    attempts: nextAttempts,
    workers: nextWorkers,
    session: {
      ...mission.session,
      active: true,
      incarnationId: newClock.processIncarnation,
      clockSource: newClock.clockSource,
      lastMonotonicMs: newClock.monotonicMs,
      continuousActiveMs: 0,
    },
  };

  const event = BuildMissionEvent(nextMission, actor, newClock, {
    kind: "session_recovered",
    previousStatus: mission.status,
    nextStatus: mission.status,
    details: {
      priorIncarnationId: mission.session.incarnationId,
      newIncarnationId: newClock.processIncarnation,
    },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}
