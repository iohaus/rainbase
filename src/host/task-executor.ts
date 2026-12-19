import type { AttemptId, Mission, Result, TaskRecord, WorkerId } from "../state/index.ts";

export interface AttemptWork {
  readonly mission: Mission;
  readonly task: TaskRecord;
  readonly attemptId: AttemptId;
  readonly workerId: WorkerId;
}

export type AttemptOutcome =
  | { readonly kind: "output"; readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly kind: "rejected"; readonly reason: string; readonly permanent: boolean };

export interface TaskExecutor {
  readonly taskKind: string;
  Execute(work: AttemptWork): Promise<Result<AttemptOutcome>>;
}
