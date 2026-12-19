import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { RecoveryReconciler, type OmegaRecoveryControl, type OmegaRunView } from "../../src/coordinator/recovery-reconciler.ts";
import { RainbaseHost } from "../../src/host/rainbase-host.ts";
import {
  AsArtifactId,
  AsAttemptId,
  AsOperationId,
  AsWorkerId,
  AsProcessIncarnationId,
  CreateSystemMonotonicClock,
  Ok,
  SHA256Hex,
  ValidateMissionConsistency,
  type CanonicalValue,
  type Mission,
} from "../../src/state/index.ts";
import { ToolGateway, type ReconcileOutcome, type ToolRegistration } from "../../src/tools/gateway/index.ts";
import {
  COORDINATOR_ACTOR,
  CommitOutput,
  OPERATOR,
  Must,
  OpenStores,
  PublishOutput,
  RECOVERY_MISSION_ID,
  SeedMission,
  StartAttempt,
  T1,
  T2,
  T3,
  type Stores,
} from "../support/recovery-fixtures.ts";

const dirs: string[] = [];
const open: Stores[] = [];

afterEach(() => {
  for (const stores of open.splice(0)) stores.Close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function DataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rainbase-recovery-"));
  dirs.push(dir);
  return dir;
}

function Open(dataDir: string, incarnation: string): Stores {
  const stores = OpenStores(dataDir, incarnation);
  open.push(stores);
  return stores;
}

function Mission(stores: Stores): Mission {
  return Must(stores.coordinator.InspectMission(RECOVERY_MISSION_ID));
}

function CrashedMidRun(dataDir: string): { readonly artifactDigest: string } {
  const before = Open(dataDir, "proc-before");
  SeedMission(before.coordinator);
  const a1 = StartAttempt(before.coordinator, T1, "a1", "w1");
  const output = PublishOutput(before.coordinator, a1, "x-t1");
  CommitOutput(before.coordinator, T1, a1, output);
  StartAttempt(before.coordinator, T2, "a2", "w2");
  const digest = Mission(before).artifacts[output]?.digest ?? "";
  before.Close();
  open.splice(open.indexOf(before), 1);
  return { artifactDigest: digest };
}

describe("Mission recovery after a process stop", () => {
  it("preserves committed work, invalidates old leases, retries interrupted work and records every decision", async () => {
    const dataDir = DataDir();
    CrashedMidRun(dataDir);
    const after = Open(dataDir, "proc-after");
    const reports = Must(await new RecoveryReconciler({ coordinator: after.coordinator, actor: COORDINATOR_ACTOR }).RecoverAll());
    expect(reports).toHaveLength(1);
    const { decisions } = reports[0] ?? { decisions: undefined };
    expect(decisions).toMatchObject({
      priorIncarnationId: "proc-before",
      newIncarnationId: "proc-after",
      committedTaskIds: ["t1"],
      invalidatedLeaseTaskIds: ["t2"],
      restoredWorkerIds: ["w2"],
      interruptedAttemptIds: ["a2"],
      uncertainAttemptIds: [],
      retryableTaskIds: ["t2"],
      blockedTaskIds: [],
      readyTaskIds: ["t2"],
      artifactsVerified: 1,
      artifactProblems: [],
      missionBlocked: false,
    });

    const mission = Mission(after);
    expect(mission.tasks[T1]?.status).toBe("committed");
    expect(mission.attempts["a2"]?.status).toBe("interrupted");
    expect(mission.tasks[T2]?.fenceCounter).toBe(2);
    expect(mission.events.slice(-2).map((event) => event.kind)).toEqual(["mission_recovered", "recovery_limitations"]);
    expect(ValidateMissionConsistency(mission)).toEqual([]);

    const schedule = Must(after.coordinator.PlanSchedule(RECOVERY_MISSION_ID));
    expect(schedule.map((assignment) => assignment.taskId)).not.toContain(T1);
    expect(schedule.map((assignment) => assignment.taskId)).not.toContain(T3);

    const staleOutput = after.coordinator.PublishAndFinalizeArtifact(RECOVERY_MISSION_ID, AsArtifactId("x-stale"), AsAttemptId("a2"), Buffer.from("{}"), "application/json", COORDINATOR_ACTOR);
    expect(staleOutput.ok).toBe(false);

    const again = Must(await new RecoveryReconciler({ coordinator: after.coordinator, actor: COORDINATOR_ACTOR }).RecoverAll());
    expect(again).toHaveLength(0);

    expect(mission.workers["w2"]?.status).toBe("available");
    const retry = StartAttempt(after.coordinator, T2, "a3", "w2");
    expect(Mission(after).attempts[retry]?.status).toBe("running");
  });

  it("turns an interrupted external call into an unknown outcome that blocks blind retries until it is reconciled", async () => {
    const dataDir = DataDir();
    const before = Open(dataDir, "proc-before");
    SeedMission(before.coordinator);
    const a2 = StartAttempt(before.coordinator, T2, "a2", "w2");
    const key = SHA256Hex("push branch");
    Must(
      before.coordinator.BeginExternalOperation(
        RECOVERY_MISSION_ID,
        { operationId: AsOperationId("op-1"), operationKey: key, taskId: T2, attemptId: a2, kind: "remote_write@1", externalSystem: "remote", requestDigest: key, idempotencyKey: key, appliesOnce: true, requestArgs: { target: "x" } },
        COORDINATOR_ACTOR,
      ),
    );
    before.Close();
    open.splice(open.indexOf(before), 1);

    const after = Open(dataDir, "proc-after");
    const unreconciled = Must(await new RecoveryReconciler({ coordinator: after.coordinator, actor: COORDINATOR_ACTOR }).RecoverMission(RECOVERY_MISSION_ID));
    expect(unreconciled.decisions).toMatchObject({ newlyUnknownOperationIds: ["op-1"], uncertainAttemptIds: ["a2"], blockedTaskIds: ["t2"] });
    expect(unreconciled.stillBlockedTaskIds).toEqual(["t2"]);
    const operatorUnblock = after.coordinator.ClearTaskBlock(RECOVERY_MISSION_ID, T2, "operator wants to retry", OPERATOR);
    expect(!operatorUnblock.ok && operatorUnblock.error.code).toBe("EXTERNAL_OP_UNRECONCILED");
    const blindRetry = after.coordinator.BeginTaskAttempt(
      RECOVERY_MISSION_ID,
      { taskId: T2, workerId: AsWorkerId("w2"), attemptId: AsAttemptId("a3"), leaseDurationMs: 60_000, inputDigest: key },
      COORDINATOR_ACTOR,
    );
    expect(blindRetry.ok).toBe(false);

    const seenArgs: CanonicalValue[] = [];
    const remoteWrite: ToolRegistration = {
      name: "remote_write",
      version: "1",
      capability: "create_pull_request",
      externalSystem: "remote",
      mutatesExternalState: true,
      requiresApproval: false,
      Reconcile(args): Promise<ReconcileOutcome> {
        seenArgs.push(args);
        return Promise.resolve({ status: "failed", note: "The remote shows no such write" });
      },
      Execute: () => Promise.resolve({ status: "succeeded", output: null }),
    };
    after.Close();
    open.splice(open.indexOf(after), 1);
    const later = Open(dataDir, "proc-later");
    const laterGateway = new ToolGateway(later.coordinator, CreateSystemMonotonicClock(AsProcessIncarnationId("proc-later")));
    Must(laterGateway.RegisterTool(remoteWrite));
    const reconciled = Must(
      await new RecoveryReconciler({ coordinator: later.coordinator, actor: COORDINATOR_ACTOR, operations: laterGateway }).RecoverMission(RECOVERY_MISSION_ID),
    );
    expect(seenArgs).toEqual([{ target: "x" }]);
    expect(reconciled.operations).toMatchObject([{ operationId: "op-1", outcome: "failed" }]);
    expect(reconciled.unblockedTaskIds).toEqual(["t2"]);
    expect(Mission(later).externalOperations["op-1"]?.status).toBe("failed");
    expect(Mission(later).tasks[T2]?.status).toBe("retryable");
  });

  it("blocks the mission when a durable artifact is missing or corrupt instead of trusting it", async () => {
    for (const damage of ["missing", "corrupt"] as const) {
      const dataDir = DataDir();
      const { artifactDigest } = CrashedMidRun(dataDir);
      const objectPath = join(dataDir, "artifacts", "objects", artifactDigest.slice(0, 2), artifactDigest);
      if (damage === "missing") {
        unlinkSync(objectPath);
      } else {
        writeFileSync(objectPath, "tampered");
      }
      const after = Open(dataDir, `proc-after-${damage}`);
      const report = Must(await new RecoveryReconciler({ coordinator: after.coordinator, actor: COORDINATOR_ACTOR }).RecoverMission(RECOVERY_MISSION_ID));
      expect(report.decisions.artifactProblems, damage).toEqual([{ artifactId: "x-t1", status: damage }]);
      expect(report.decisions.missionBlocked).toBe(true);
      expect(Mission(after).status).toBe("blocked");
      expect(Must(after.coordinator.PlanSchedule(RECOVERY_MISSION_ID))).toEqual([]);
    }
  });

  it("refuses to recover from a ledger with a broken event sequence", async () => {
    const dataDir = DataDir();
    CrashedMidRun(dataDir);
    const db = new DatabaseSync(join(dataDir, "rainbase.sqlite"));
    db.prepare("DELETE FROM events WHERE mission_id = ? AND sequence = 3").run(RECOVERY_MISSION_ID);
    db.close();
    const after = Open(dataDir, "proc-after");
    const result = await new RecoveryReconciler({ coordinator: after.coordinator, actor: COORDINATOR_ACTOR }).RecoverAll();
    expect(!result.ok && result.error.code).toBe("EVENT_SEQUENCE_GAP");
  });

  it("cancels Omega runs left by the stopped process and records the recovery boundary without using their output", async () => {
    const dataDir = DataDir();
    CrashedMidRun(dataDir);
    const after = Open(dataDir, "proc-after");
    const cancelled: string[] = [];
    const runs: OmegaRunView[] = [
      { omegaRunId: "run-a2", status: "running", checkpointCount: 2, metadata: { missionId: RECOVERY_MISSION_ID, taskId: "t2", attemptId: "a2" } },
      { omegaRunId: "run-orphan", status: "queued", checkpointCount: 0, metadata: { missionId: RECOVERY_MISSION_ID, attemptId: "a-never-recorded" } },
      { omegaRunId: "run-other-mission", status: "running", checkpointCount: 0, metadata: { missionId: "m-other" } },
    ];
    const omega: OmegaRecoveryControl = {
      ListUnfinishedRuns: () => Promise.resolve(Ok(runs)),
      CancelForRecovery: (runId) => {
        cancelled.push(runId);
        return Promise.resolve(Ok(null));
      },
    };
    const report = Must(await new RecoveryReconciler({ coordinator: after.coordinator, actor: COORDINATOR_ACTOR, omega }).RecoverMission(RECOVERY_MISSION_ID));
    expect(cancelled).toEqual(["run-a2", "run-orphan"]);
    expect(report.omegaRuns.map((run) => [run.omegaRunId, run.boundary, run.cancelled])).toEqual([
      ["run-a2", "new_attempt", true],
      ["run-orphan", "unknown", true],
    ]);
    const audits = Mission(after).events.filter((event) => event.kind === "omega_run_reconciled");
    expect(audits.map((event) => event.details["omegaRunId"])).toEqual(["run-a2", "run-orphan"]);
    expect(Mission(after).tasks[T2]?.status).toBe("retryable");
  });

  it("recovers missions when the host starts on a data directory left by a stopped process", async () => {
    const dataDir = DataDir();
    CrashedMidRun(dataDir);
    const host = Must(
      await RainbaseHost.Start({ dataDir, authToken: "test-token", clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-host")) }),
    );
    try {
      expect(host.recoveryReports.map((report) => [report.missionId, report.decisions.retryableTaskIds])).toEqual([[RECOVERY_MISSION_ID, ["t2"]]]);
      expect(host.recoveryReports[0]).toMatchObject({ operationsReconciled: false, omegaInspected: false });
      const limitations = Must(host.coordinator.InspectMission(RECOVERY_MISSION_ID)).events.filter((event) => event.kind === "recovery_limitations");
      expect(limitations.map((event) => event.details)).toEqual([expect.objectContaining({ operationsReconciled: false, omegaInspected: false })]);
    } finally {
      await host.Close();
    }
  });

  it("reconciles operations and Omega runs during host start-up when the host is given both", async () => {
    const dataDir = DataDir();
    CrashedMidRun(dataDir);
    const cancelled: string[] = [];
    const omega: OmegaRecoveryControl = {
      ListUnfinishedRuns: () =>
        Promise.resolve(Ok([{ omegaRunId: "run-a2", status: "running", checkpointCount: 0, metadata: { missionId: RECOVERY_MISSION_ID, attemptId: "a2" } }])),
      CancelForRecovery: (runId) => {
        cancelled.push(runId);
        return Promise.resolve(Ok(null));
      },
    };
    const operations = { ReconcileOperations: () => Promise.resolve(Ok([])) };
    const host = Must(
      await RainbaseHost.Start({
        dataDir,
        authToken: "test-token",
        clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-host-full")),
        recovery: { operations, omega },
      }),
    );
    try {
      expect(host.recoveryReports[0]).toMatchObject({ operationsReconciled: true, omegaInspected: true });
      expect(cancelled).toEqual(["run-a2"]);
      expect(Must(host.coordinator.InspectMission(RECOVERY_MISSION_ID)).events.some((event) => event.kind === "recovery_limitations")).toBe(false);
    } finally {
      await host.Close();
    }
  });
});
