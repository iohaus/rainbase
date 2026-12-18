import { CheckedAdd } from "./arithmetic.ts";
import type { ClockReading } from "./clock.ts";
import {
  AsEventId,
  type ApprovalId,
  type ArtifactId,
  type AttemptId,
  type EventId,
  type OperationId,
  type TaskId,
} from "./ids.ts";
import { Err, Ok, type Result } from "./result.ts";
import type { Actor, Mission, MissionEvent } from "./types.ts";

export interface MissionChange {
  readonly mission: Mission;
  readonly event: MissionEvent;
}

export interface EventFields {
  readonly kind: string;
  readonly taskId?: TaskId | null;
  readonly attemptId?: AttemptId | null;
  readonly externalOperationId?: OperationId | null;
  readonly causationId?: EventId | null;
  readonly approvalId?: ApprovalId | null;
  readonly inputArtifactIds?: readonly ArtifactId[];
  readonly outputArtifactIds?: readonly ArtifactId[];
  readonly previousStatus?: string | null;
  readonly nextStatus?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

export function BuildMissionEvent(
  mission: Mission,
  actor: Actor,
  clock: ClockReading,
  fields: EventFields,
): Result<MissionEvent> {
  const nextSequence = CheckedAdd(mission.events.length, 1, "eventSequence");
  if (!nextSequence.ok) {
    return Err(nextSequence.error);
  }
  const eventId = AsEventId(`${mission.missionId}:evt:${String(nextSequence.value)}`);
  return Ok({
    eventId,
    sequence: nextSequence.value,
    missionId: mission.missionId,
    revisionId: mission.currentRevisionId,
    taskId: fields.taskId ?? null,
    attemptId: fields.attemptId ?? null,
    externalOperationId: fields.externalOperationId ?? null,
    actorId: actor.actorId,
    actorRole: actor.role,
    kind: fields.kind,
    wallClockUtc: clock.wallClockUtc,
    monotonicMs: clock.monotonicMs,
    clockSource: clock.clockSource,
    incarnationId: clock.processIncarnation,
    causationId: fields.causationId ?? null,
    approvalId: fields.approvalId ?? null,
    inputArtifactIds: fields.inputArtifactIds ?? [],
    outputArtifactIds: fields.outputArtifactIds ?? [],
    previousStatus: fields.previousStatus ?? null,
    nextStatus: fields.nextStatus ?? null,
    details: fields.details ?? {},
  });
}

export function AppendMissionEvent(nextMission: Mission, event: MissionEvent): MissionChange {
  return {
    mission: {
      ...nextMission,
      events: [...nextMission.events, event],
    },
    event,
  };
}
