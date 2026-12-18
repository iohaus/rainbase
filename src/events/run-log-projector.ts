import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MissionEvent } from "../state/index.ts";

export interface RunLogLine {
  readonly wallClockUtc: string;
  readonly incarnationId: string;
  readonly monotonicMs: number;
  readonly clockSource: string;
  readonly sequence: number;
  readonly eventId: string;
  readonly missionId: string;
  readonly revisionId: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly externalOperationId: string | null;
  readonly actorId: string;
  readonly actorRole: string;
  readonly kind: string;
  readonly previousStatus: string | null;
  readonly nextStatus: string | null;
  readonly approvalId: string | null;
  readonly inputArtifactIds: readonly string[];
  readonly outputArtifactIds: readonly string[];
}

export function FormatRunLogLine(event: MissionEvent): RunLogLine {
  return {
    wallClockUtc: event.wallClockUtc,
    incarnationId: event.incarnationId,
    monotonicMs: event.monotonicMs,
    clockSource: event.clockSource,
    sequence: event.sequence,
    eventId: event.eventId,
    missionId: event.missionId,
    revisionId: event.revisionId,
    taskId: event.taskId,
    attemptId: event.attemptId,
    externalOperationId: event.externalOperationId,
    actorId: event.actorId,
    actorRole: event.actorRole,
    kind: event.kind,
    previousStatus: event.previousStatus,
    nextStatus: event.nextStatus,
    approvalId: event.approvalId,
    inputArtifactIds: event.inputArtifactIds,
    outputArtifactIds: event.outputArtifactIds,
  };
}

export class RunLogProjector {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
    mkdirSync(dirname(this.filePath), { recursive: true });
  }

  Append(event: MissionEvent): void {
    const line = JSON.stringify(FormatRunLogLine(event));
    appendFileSync(this.filePath, `${line}\n`, { encoding: "utf8", mode: 0o644 });
  }
}
