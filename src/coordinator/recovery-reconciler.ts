import {
  Err,
  MakeError,
  Ok,
  TERMINAL_MISSION_STATUSES,
  UNCERTAIN_TASK_REASON,
  type Actor,
  type ArtifactCheck,
  type MissionId,
  type RecoveryDecisions,
  type Result,
} from "../state/index.ts";
import type { MissionCoordinator } from "./mission-coordinator.ts";

export interface OmegaRunView {
  readonly omegaRunId: string;
  readonly status: string;
  readonly checkpointCount: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface OmegaRecoveryControl {
  ListUnfinishedRuns(): Promise<Result<readonly OmegaRunView[]>>;
  CancelForRecovery(omegaRunId: string, reason: string): Promise<Result<unknown>>;
}

export interface OperationReconciler {
  ReconcileOperations(
    missionId: MissionId,
    actor: Actor,
  ): Promise<Result<readonly { readonly operationId: string; readonly outcome: string; readonly note: string }[]>>;
}

export type RecoveryBoundary = "new_attempt" | "unknown";

export interface OmegaRunDecision {
  readonly omegaRunId: string;
  readonly attemptId: string | null;
  readonly observedStatus: string;
  readonly checkpointCount: number;
  readonly boundary: RecoveryBoundary;
  readonly cancelled: boolean;
  readonly note: string;
}

export interface MissionRecoveryReport {
  readonly missionId: MissionId;
  readonly decisions: RecoveryDecisions;
  readonly operations: readonly { readonly operationId: string; readonly outcome: string; readonly note: string }[];
  readonly unblockedTaskIds: readonly string[];
  readonly stillBlockedTaskIds: readonly string[];
  readonly omegaRuns: readonly OmegaRunDecision[];
  readonly operationsReconciled: boolean;
  readonly omegaInspected: boolean;
}

export interface RecoveryReconcilerDependencies {
  readonly coordinator: MissionCoordinator;
  readonly actor: Actor;
  readonly operations?: OperationReconciler;
  readonly omega?: OmegaRecoveryControl;
}

const MISSION_PAGE_SIZE = 100;
const MAX_MISSION_PAGES = 1_000;
const CANCEL_REASON = "Rainbase restarted; the interrupted attempt will be retried as a new attempt";

export class RecoveryReconciler {
  private readonly deps: RecoveryReconcilerDependencies;

  constructor(deps: RecoveryReconcilerDependencies) {
    this.deps = deps;
  }

  async RecoverAll(): Promise<Result<readonly MissionRecoveryReport[]>> {
    const integrity = this.deps.coordinator.VerifyLedgerIntegrity();
    if (!integrity.ok) {
      return integrity;
    }
    const current = this.deps.coordinator.CurrentIncarnation();
    const reports: MissionRecoveryReport[] = [];
    for (let page = 0; page < MAX_MISSION_PAGES; page += 1) {
      const summaries = this.deps.coordinator.ListMissions(MISSION_PAGE_SIZE, page * MISSION_PAGE_SIZE);
      if (!summaries.ok) {
        return summaries;
      }
      for (const summary of summaries.value) {
        const mission = this.deps.coordinator.InspectMission(summary.missionId);
        if (!mission.ok) {
          return mission;
        }
        if (TERMINAL_MISSION_STATUSES.has(mission.value.status) || mission.value.session.incarnationId === current) {
          continue;
        }
        const report = await this.RecoverMission(summary.missionId);
        if (!report.ok) {
          return report;
        }
        reports.push(report.value);
      }
      if (summaries.value.length < MISSION_PAGE_SIZE) {
        return Ok(reports);
      }
    }
    return Err(MakeError("resource_limit", "TOO_MANY_MISSIONS", "Recovery stopped after the maximum number of mission pages"));
  }

  async RecoverMission(missionId: MissionId): Promise<Result<MissionRecoveryReport>> {
    const loaded = this.deps.coordinator.InspectMission(missionId);
    if (!loaded.ok) {
      return loaded;
    }
    const artifactChecks: ArtifactCheck[] = Object.values(loaded.value.artifacts)
      .filter((artifact) => artifact.status === "durable")
      .map((artifact) => {
        const verified = this.deps.coordinator.VerifyArtifact(artifact.digest);
        if (verified.ok) {
          return { artifactId: artifact.artifactId, status: "verified" as const };
        }
        return { artifactId: artifact.artifactId, status: verified.error.code === "ARTIFACT_MISSING" ? ("missing" as const) : ("corrupt" as const) };
      });
    const recovered = this.deps.coordinator.RecoverMission(missionId, { artifactChecks }, this.deps.actor);
    if (!recovered.ok) {
      return recovered;
    }
    const decisions = recovered.value.decisions;

    let operations: MissionRecoveryReport["operations"] = [];
    if (this.deps.operations !== undefined) {
      const reconciled = await this.deps.operations.ReconcileOperations(missionId, this.deps.actor);
      if (!reconciled.ok) {
        return reconciled;
      }
      operations = reconciled.value;
    }

    const unblocked: string[] = [];
    const stillBlocked: string[] = [];
    const afterOperations = this.deps.coordinator.InspectMission(missionId);
    if (!afterOperations.ok) {
      return afterOperations;
    }
    if (!decisions.missionBlocked) {
      for (const task of Object.values(afterOperations.value.tasks).sort((left, right) => left.taskId.localeCompare(right.taskId))) {
        if (task.status !== "blocked" || task.blockReason !== UNCERTAIN_TASK_REASON) {
          continue;
        }
        const cleared = this.deps.coordinator.ClearTaskBlock(missionId, task.taskId, "External operations reconciled after restart", this.deps.actor);
        (cleared.ok ? unblocked : stillBlocked).push(task.taskId);
      }
    }

    const omegaRuns = await this.ReconcileOmegaRuns(missionId);
    if (!omegaRuns.ok) {
      return omegaRuns;
    }
    const operationsReconciled = this.deps.operations !== undefined;
    const omegaInspected = this.deps.omega !== undefined;
    if (!operationsReconciled || !omegaInspected) {
      const limitation = this.deps.coordinator.RecordAuditEvent(missionId, this.deps.actor, "recovery_limitations", null, null, {
        operationsReconciled,
        omegaInspected,
        unresolvedOperationIds: decisions.unresolvedOperationIds,
        note: "Recovery ran without every reconciler; skipped stores were not inspected and their state is unknown, not empty",
      });
      if (!limitation.ok) {
        return limitation;
      }
    }
    return Ok({
      missionId,
      decisions,
      operations,
      unblockedTaskIds: unblocked,
      stillBlockedTaskIds: stillBlocked,
      omegaRuns: omegaRuns.value,
      operationsReconciled,
      omegaInspected,
    });
  }

  private async ReconcileOmegaRuns(missionId: MissionId): Promise<Result<readonly OmegaRunDecision[]>> {
    if (this.deps.omega === undefined) {
      return Ok([]);
    }
    const listed = await this.deps.omega.ListUnfinishedRuns();
    if (!listed.ok) {
      return listed;
    }
    const mission = this.deps.coordinator.InspectMission(missionId);
    if (!mission.ok) {
      return mission;
    }
    const decisions: OmegaRunDecision[] = [];
    for (const run of listed.value) {
      if (run.metadata["missionId"] !== missionId) {
        continue;
      }
      const rawAttemptId = run.metadata["attemptId"];
      const attemptId = typeof rawAttemptId === "string" ? rawAttemptId : null;
      const attempt = attemptId === null ? undefined : mission.value.attempts[attemptId];
      const cancelled = await this.deps.omega.CancelForRecovery(run.omegaRunId, CANCEL_REASON);
      const decision: OmegaRunDecision = {
        omegaRunId: run.omegaRunId,
        attemptId,
        observedStatus: run.status,
        checkpointCount: run.checkpointCount,
        boundary: attempt === undefined ? "unknown" : "new_attempt",
        cancelled: cancelled.ok,
        note: cancelled.ok
          ? attempt === undefined
            ? "Run has no matching Rainbase attempt; cancelled without using its output"
            : `Run belonged to ${attempt.status} attempt; cancelled and any output ignored`
          : `Cancellation failed: ${cancelled.error.message}`,
      };
      const audited = this.deps.coordinator.RecordAuditEvent(
        missionId,
        this.deps.actor,
        "omega_run_reconciled",
        attempt?.taskId ?? null,
        attempt?.attemptId ?? null,
        { ...decision },
      );
      if (!audited.ok) {
        return audited;
      }
      decisions.push(decision);
    }
    return Ok(decisions);
  }
}
