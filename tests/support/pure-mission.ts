import {
  AsArtifactId,
  AsAttemptId,
  AsMissionRevisionId,
  AsProcessIncarnationId,
  AsPropertyId,
  AsWorkerId,
  BeginTaskAttempt,
  CommitTaskOutcome,
  FinalizeArtifact,
  InitializeMission,
  LaunchMission,
  MarkTaskReady,
  RecordStagedArtifact,
  SHA256Hex,
  VerifyAttemptOutput,
  type Actor,
  type ClockReading,
  type InitializeMissionInput,
  type Mission,
  type MissionChange,
  type PropertyRecord,
  type Result,
  type TaskId,
} from "../../src/state/index.ts";
import { RecoveryMissionInput } from "./recovery-fixtures.ts";

export const HUMAN: Actor = { actorId: "operator-1", role: "human" };
export const COORDINATOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };

export function At(monotonicMs: number, incarnation = "proc-a", wallClockUtc = "2026-12-19T10:00:00.000Z"): ClockReading {
  return { monotonicMs, wallClockUtc, clockSource: "test.monotonic", processIncarnation: AsProcessIncarnationId(incarnation) };
}

export function Apply(result: Result<MissionChange>): Mission {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.mission;
}

export function Code(result: Result<unknown>): string {
  return result.ok ? "ok" : result.error.code;
}

export function Property(id: string, overrides: Partial<PropertyRecord> = {}): PropertyRecord {
  return {
    propertyId: AsPropertyId(id),
    createdInRevision: AsMissionRevisionId("rev-1"),
    requirementRefs: [],
    expression: "[](committed => durable)",
    kind: "safety",
    assumptions: [],
    scope: "mission",
    sourceRefs: [],
    status: "open",
    waiverApprovalId: null,
    ...overrides,
  };
}

export function Launched(input: InitializeMissionInput = RecoveryMissionInput()): Mission {
  return Apply(LaunchMission(Apply(InitializeMission(input, HUMAN, At(0))), HUMAN, At(1)));
}

export function RunTask(mission: Mission, taskId: TaskId, ms: number): Mission {
  let next = Apply(MarkTaskReady(mission, taskId, COORDINATOR, At(ms)));
  const attemptId = AsAttemptId(`a-${taskId}`);
  const artifactId = AsArtifactId(`x-${taskId}`);
  const digest = SHA256Hex(taskId);
  next = Apply(BeginTaskAttempt(next, { taskId, workerId: AsWorkerId("w1"), attemptId, leaseDurationMs: 60_000, inputDigest: digest }, COORDINATOR, At(ms + 1)));
  next = Apply(RecordStagedArtifact(next, { artifactId, attemptId, digest, mediaType: "application/json", sizeBytes: 8 }, COORDINATOR, At(ms + 2)));
  next = Apply(FinalizeArtifact(next, artifactId, digest, COORDINATOR, At(ms + 3)));
  next = Apply(VerifyAttemptOutput(next, taskId, attemptId, artifactId, true, COORDINATOR, At(ms + 4)));
  return Apply(CommitTaskOutcome(next, taskId, attemptId, artifactId, COORDINATOR, At(ms + 5)));
}
