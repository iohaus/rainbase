import type {
  ApplyRevisionInput,
  ProposeRevisionInput,
  ApprovalId,
  ApprovalRequestId,
  ApprovalRevocationId,
  ArtifactId,
  DecisionValue,
  InitializeMissionInput,
  MissionId,
  RainbaseError,
  TaskId,
} from "../state/index.ts";

export type ResponseSource = "ledger" | "runtime";

export interface ControlEnvelope<T> {
  readonly ok: true;
  readonly source: ResponseSource;
  readonly wallClockUtc: string;
  readonly monotonicMs: number;
  readonly incarnationId: string;
  readonly data: T;
}

export interface ControlErrorEnvelope {
  readonly ok: false;
  readonly wallClockUtc: string;
  readonly monotonicMs: number;
  readonly incarnationId: string;
  readonly error: RainbaseError;
}

export type ControlResponse<T> = ControlEnvelope<T> | ControlErrorEnvelope;

export type ControlRequest =
  | { readonly action: "mission.create"; readonly payload: InitializeMissionInput }
  | { readonly action: "mission.inspect"; readonly payload: { readonly missionId: MissionId } }
  | { readonly action: "mission.list"; readonly payload?: { readonly limit?: number | undefined; readonly offset?: number | undefined } | undefined }
  | { readonly action: "mission.start"; readonly payload: { readonly missionId: MissionId } }
  | { readonly action: "mission.pause"; readonly payload: { readonly missionId: MissionId; readonly reason: string } }
  | { readonly action: "mission.resume"; readonly payload: { readonly missionId: MissionId } }
  | { readonly action: "mission.cancel"; readonly payload: { readonly missionId: MissionId; readonly reason: string } }
  | { readonly action: "mission.unblock"; readonly payload: { readonly missionId: MissionId; readonly resolutionBasis: string } }
  | { readonly action: "mission.propose_revision"; readonly payload: { readonly missionId: MissionId; readonly proposal: ProposeRevisionInput } }
  | { readonly action: "mission.revise"; readonly payload: { readonly missionId: MissionId; readonly revision: ApplyRevisionInput } }
  | {
      readonly action: "mission.successor";
      readonly payload: {
        readonly predecessorMissionId: MissionId;
        readonly input: Omit<InitializeMissionInput, "predecessor">;
        readonly basis: string;
      };
    }
  | { readonly action: "task.list"; readonly payload: { readonly missionId: MissionId } }
  | { readonly action: "task.inspect"; readonly payload: { readonly missionId: MissionId; readonly taskId: TaskId } }
  | { readonly action: "approval.list"; readonly payload: { readonly missionId: MissionId } }
  | {
      readonly action: "approval.decide";
      readonly payload: {
        readonly missionId: MissionId;
        readonly approvalId: ApprovalId;
        readonly requestId: ApprovalRequestId;
        readonly decision: DecisionValue;
        readonly expiresAtUtc: string | null;
      };
    }
  | {
      readonly action: "approval.revoke";
      readonly payload: {
        readonly missionId: MissionId;
        readonly revocationId: ApprovalRevocationId;
        readonly approvalId: ApprovalId;
        readonly reason: string;
      };
    }
  | { readonly action: "artifact.inspect"; readonly payload: { readonly missionId: MissionId; readonly artifactId: ArtifactId } }
  | { readonly action: "artifact.verify"; readonly payload: { readonly missionId: MissionId; readonly artifactId: ArtifactId } }
  | { readonly action: "events.list"; readonly payload: { readonly missionId: MissionId; readonly limit?: number | undefined; readonly offset?: number | undefined } }
  | { readonly action: "session.status"; readonly payload: { readonly missionId: MissionId } }
  | { readonly action: "report.export"; readonly payload: { readonly missionId: MissionId } };
