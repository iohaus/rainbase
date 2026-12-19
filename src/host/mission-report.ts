import { REPORT_TASK_KIND } from "../scheduler/mission-step.ts";
import { Ok, RequiredTaskIds, type Mission, type Result } from "../state/index.ts";
import type { AttemptOutcome, AttemptWork, TaskExecutor } from "./task-executor.ts";

const REPORT_MEDIA_TYPE = "application/json";
const REPORT_FORMAT = "rainbase.mission-report/1";

export function BuildMissionReport(mission: Mission): Record<string, unknown> {
  const required = new Set<string>(RequiredTaskIds(mission));
  const tasks = Object.values(mission.tasks)
    .filter((task) => task.kind !== REPORT_TASK_KIND)
    .sort((left, right) => left.taskId.localeCompare(right.taskId))
    .map((task) => {
      const artifact = task.committedArtifactId === null ? undefined : mission.artifacts[task.committedArtifactId];
      return {
        taskId: task.taskId,
        kind: task.kind,
        required: required.has(task.taskId),
        status: task.status,
        artifactId: task.committedArtifactId,
        artifactDigest: artifact?.digest ?? null,
      };
    });
  return {
    format: REPORT_FORMAT,
    missionId: mission.missionId,
    revisionId: mission.currentRevisionId,
    tasks,
    lastEventSequence: mission.events.at(-1)?.sequence ?? 0,
  };
}

export class MissionReportExecutor implements TaskExecutor {
  readonly taskKind = REPORT_TASK_KIND;

  Execute(work: AttemptWork): Promise<Result<AttemptOutcome>> {
    const bytes = new TextEncoder().encode(JSON.stringify(BuildMissionReport(work.mission)));
    return Promise.resolve(Ok({ kind: "output", bytes, mediaType: REPORT_MEDIA_TYPE }));
  }
}
