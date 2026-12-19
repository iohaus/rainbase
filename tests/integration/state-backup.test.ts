import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RecoveryReconciler } from "../../src/coordinator/recovery-reconciler.ts";
import { RainbaseHost } from "../../src/host/rainbase-host.ts";
import { BackupScheduler, MAX_BACKUP_INTERVAL_MS, StateBackup, type BackupRun } from "../../src/persistence/backup/state-backup.ts";
import { AsProcessIncarnationId, CreateSystemMonotonicClock } from "../../src/state/index.ts";
import { CHILD_STALL_MARGIN_MS, CHILD_TASK_TIMEOUT_MS, OpenRunner, ScriptedModel, WORKER_ROLE } from "../support/omega-fixtures.ts";
import {
  COORDINATOR_ACTOR,
  CommitOutput,
  Must,
  OpenStores,
  PublishOutput,
  RECOVERY_MISSION_ID,
  SeedMission,
  StartAttempt,
  T1,
  T2,
} from "../support/recovery-fixtures.ts";
import { ScopeOf, type TestScope } from "../support/test-scope.ts";

const KEY_ENV = "RAINBASE_TEST_BACKUP_KEY";

interface LiveSystem {
  readonly dataDir: string;
  readonly backupRoot: string;
  readonly runIds: { readonly finishedWithoutCommit: string; readonly stillQueued: string };
}

async function BuildLiveSystem(scope: TestScope): Promise<LiveSystem> {
  const dataDir = scope.DataDir("rainbase-backup-data-");
  const backupRoot = scope.DataDir("rainbase-backup-root-");
  const stores = scope.Keep(OpenStores(dataDir, "proc-live"));
  SeedMission(stores.coordinator);
  const a1 = StartAttempt(stores.coordinator, T1, "a1", "w1");
  CommitOutput(stores.coordinator, T1, a1, PublishOutput(stores.coordinator, a1, "x-t1"));
  const a2 = StartAttempt(stores.coordinator, T2, "a2", "w2");
  const runner = scope.Keep(
    await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("output Rainbase never accepted")), join(dataDir, "writes.log"), {
      workerId: "live-worker",
      designatedRecoveryWorker: false,
      taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
      stallMarginMs: CHILD_STALL_MARGIN_MS,
    }),
  );
  const finished = Must(await runner.SubmitAttemptRun({ missionId: RECOVERY_MISSION_ID, taskId: T2, attemptId: a2, roleId: WORKER_ROLE, prompt: "work" }));
  expect(Must(await runner.RunNextQueued())?.status).toBe("succeeded");
  const queued = Must(await runner.SubmitAttemptRun({ missionId: RECOVERY_MISSION_ID, taskId: T2, attemptId: a2, roleId: WORKER_ROLE, prompt: "second run" }));
  return { dataDir, backupRoot, runIds: { finishedWithoutCommit: finished.omegaRunId, stillQueued: queued.omegaRunId } };
}

describe.concurrent("State backup and restore", { timeout: 30_000 }, () => {
  it("takes an online, verified generation of all three stores while the ledger is open, with watermarks from the snapshot", async (context) => {
    const scope = ScopeOf(context);
    const live = await BuildLiveSystem(scope);
    const backup = new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 3 });
    const manifest = Must(await backup.CreateGeneration());
    expect(manifest.databases.map((database) => database.file)).toEqual(["rainbase.sqlite", "omega-runs.sqlite", "omega-journal.sqlite"]);
    expect(manifest.semantics).toContain("not one atomic cross-database snapshot");
    const liveMission = Must(scope.Keep(OpenStores(live.dataDir, "proc-reader")).coordinator.InspectMission(RECOVERY_MISSION_ID));
    expect(manifest.missions).toEqual([
      expect.objectContaining({
        missionId: RECOVERY_MISSION_ID,
        lastEventSequence: liveMission.events.length,
        committedTasks: [{ taskId: "t1", artifactId: "x-t1" }],
        attemptRuns: [
          { attemptId: "a2", omegaRunId: live.runIds.finishedWithoutCommit },
          { attemptId: "a2", omegaRunId: live.runIds.stillQueued },
        ],
      }),
    ]);
    expect(manifest.artifacts).toHaveLength(1);
    expect(Must(backup.ListGenerations())).toEqual([manifest.generationId]);
    expect(readdirSync(live.backupRoot).filter((name) => name.startsWith(".tmp-"))).toEqual([]);
  });

  it("keeps only the configured number of generations and refuses unsafe configurations", async (context) => {
    const scope = ScopeOf(context);
    const live = await BuildLiveSystem(scope);
    const backup = new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 3 });
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(Must(await backup.CreateGeneration()).generationId);
    }
    expect(Must(backup.ListGenerations())).toEqual(ids.slice(1));
    const tooFew = await new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 2 }).CreateGeneration();
    expect(!tooFew.ok && tooFew.error.code).toBe("TOO_FEW_RETAINED_GENERATIONS");
    const inside = await new StateBackup({ dataDir: live.dataDir, backupRoot: join(live.dataDir, "backups"), retainGenerations: 3 }).CreateGeneration();
    expect(!inside.ok && inside.error.code).toBe("BACKUP_INSIDE_DATA_DIR");
    const slow = BackupScheduler.Create(backup, MAX_BACKUP_INTERVAL_MS + 1, () => undefined);
    expect(!slow.ok && slow.error.code).toBe("INVALID_BACKUP_INTERVAL");
    const runs: BackupRun[] = [];
    const scheduler = Must(BackupScheduler.Create(backup, MAX_BACKUP_INTERVAL_MS, (run) => runs.push(run)));
    await scheduler.RunNow();
    await scheduler.Stop();
    expect(runs.map((run) => run.result.ok)).toEqual([true]);
  });

  it("restores into a clean directory and resumes only through recovery, never trusting Omega records alone", async (context) => {
    const scope = ScopeOf(context);
    const live = await BuildLiveSystem(scope);
    const backup = new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 3 });
    const manifest = Must(await backup.CreateGeneration());
    const restoredDir = join(scope.DataDir("rainbase-restored-parent-"), "data");
    const report = Must(backup.Restore(manifest.generationId, restoredDir));
    expect(report.databasesRestored).toHaveLength(3);
    expect(report.artifactsRestored).toBe(1);
    expect(report.missions).toEqual(manifest.missions);
    expect(report.durationMs).toBeLessThan(30 * 60 * 1_000);

    const restored = scope.Keep(OpenStores(restoredDir, "proc-after-restore"));
    const omega = scope.Keep(
      await OpenRunner(restoredDir, restored.coordinator, ScriptedModel(() => Promise.resolve("unused")), join(restoredDir, "writes.log"), {
        workerId: "restored-worker",
        designatedRecoveryWorker: false,
        taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
        stallMarginMs: CHILD_STALL_MARGIN_MS,
      }),
    );
    expect(Must(await omega.InspectRun(live.runIds.finishedWithoutCommit))?.status).toBe("succeeded");
    const recovered = Must(await new RecoveryReconciler({ coordinator: restored.coordinator, actor: COORDINATOR_ACTOR, omega }).RecoverMission(RECOVERY_MISSION_ID));
    expect(recovered.decisions).toMatchObject({ committedTaskIds: ["t1"], retryableTaskIds: ["t2"], artifactProblems: [] });
    expect(recovered.omegaRuns.map((run) => [run.omegaRunId, run.cancelled])).toEqual([[live.runIds.stillQueued, true]]);
    const mission = Must(restored.coordinator.InspectMission(RECOVERY_MISSION_ID));
    expect(mission.tasks[T2]?.status).toBe("retryable");
    expect(mission.tasks[T2]?.committedArtifactId).toBeNull();
  });

  it("refuses a non-empty target and generations whose databases or artifacts were altered", async (context) => {
    const scope = ScopeOf(context);
    const live = await BuildLiveSystem(scope);
    const backup = new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 3 });
    const manifest = Must(await backup.CreateGeneration());
    const occupied = scope.DataDir("rainbase-occupied-");
    writeFileSync(join(occupied, "something"), "x");
    const notEmpty = backup.Restore(manifest.generationId, occupied);
    expect(!notEmpty.ok && notEmpty.error.code).toBe("RESTORE_TARGET_NOT_EMPTY");

    const generationDir = join(live.backupRoot, manifest.generationId);
    const artifact = manifest.artifacts[0]?.digest ?? "";
    writeFileSync(join(generationDir, "artifacts", "objects", artifact.slice(0, 2), artifact), "tampered");
    const badArtifact = backup.Restore(manifest.generationId, join(scope.DataDir("rainbase-restore-"), "a"));
    expect(!badArtifact.ok && badArtifact.error.code).toBe("ARTIFACT_DIGEST_CORRUPT");

    const ledgerCopy = join(generationDir, "omega-journal.sqlite");
    const bytes = readFileSync(ledgerCopy);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(ledgerCopy, bytes);
    const badDatabase = backup.Restore(manifest.generationId, join(scope.DataDir("rainbase-restore-"), "b"));
    expect(!badDatabase.ok && badDatabase.error.code).toBe("BACKUP_DATABASE_DIGEST_MISMATCH");
  });

  it("exports an encrypted generation to a separate location and imports it back only with the right key", async (context) => {
    const scope = ScopeOf(context);
    const live = await BuildLiveSystem(scope);
    process.env[KEY_ENV] = Buffer.alloc(32, 7).toString("base64");
    const backup = new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 3 });
    const manifest = Must(await backup.CreateGeneration());
    const secondary = scope.DataDir("rainbase-secondary-");
    const exported = Must(backup.ExportEncrypted(manifest.generationId, secondary, KEY_ENV));
    const ledgerBytes = readFileSync(join(exported, "rainbase.sqlite.enc"));
    expect(ledgerBytes.includes(Buffer.from("SQLite format 3"))).toBe(false);
    expect(readFileSync(join(exported, "manifest.json.enc")).includes(Buffer.from(RECOVERY_MISSION_ID))).toBe(false);

    const otherHost = new StateBackup({ dataDir: scope.DataDir("rainbase-other-data-"), backupRoot: scope.DataDir("rainbase-other-backups-"), retainGenerations: 3 });
    process.env["RAINBASE_TEST_WRONG_KEY"] = Buffer.alloc(32, 9).toString("base64");
    const wrongKey = otherHost.ImportEncrypted(exported, "RAINBASE_TEST_WRONG_KEY");
    expect(!wrongKey.ok && wrongKey.error.code).toBe("BACKUP_IMPORT_FAILED");
    expect(Must(otherHost.ImportEncrypted(exported, KEY_ENV))).toBe(manifest.generationId);
    const restoredDir = join(scope.DataDir("rainbase-other-restore-"), "data");
    expect(Must(otherHost.Restore(manifest.generationId, restoredDir)).missions).toEqual(manifest.missions);

    const encryptedLedger = join(exported, "rainbase.sqlite.enc");
    const flipped = readFileSync(encryptedLedger);
    flipped[40] = (flipped[40] ?? 0) ^ 0x01;
    writeFileSync(encryptedLedger, flipped);
    const tampered = new StateBackup({ dataDir: scope.DataDir("rainbase-third-data-"), backupRoot: scope.DataDir("rainbase-third-backups-"), retainGenerations: 3 });
    const tamperedImport = tampered.ImportEncrypted(exported, KEY_ENV);
    expect(!tamperedImport.ok && tamperedImport.error.code).toBe("BACKUP_IMPORT_FAILED");
    const shortKey = backup.ExportEncrypted(manifest.generationId, scope.DataDir("rainbase-short-"), "RAINBASE_TEST_UNSET_KEY");
    expect(!shortKey.ok && shortKey.error.code).toBe("INVALID_BACKUP_KEY");
  });

  it("takes a generation when the host starts and another when it closes", async (context) => {
    const scope = ScopeOf(context);
    const dataDir = scope.DataDir("rainbase-host-backup-data-");
    const backupRoot = scope.DataDir("rainbase-host-backup-root-");
    const seeded = OpenStores(dataDir, "proc-seed");
    SeedMission(seeded.coordinator);
    seeded.Close();
    const host = Must(
      await RainbaseHost.Start({ scheduling: "manual", operatorId: "operator-1",
        dataDir,
        authToken: "t",
        clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-host-backup")),
        backup: { backupRoot, intervalMs: MAX_BACKUP_INTERVAL_MS, retainGenerations: 3 },
      }),
    );
    expect(host.backupRuns.map((run) => run.result.ok)).toEqual([true]);
    await host.Close();
    expect(host.backupRuns.map((run) => run.result.ok)).toEqual([true, true]);
    const generations = Must(new StateBackup({ dataDir, backupRoot, retainGenerations: 3 }).ListGenerations());
    expect(generations).toHaveLength(2);
    const unsafe = await RainbaseHost.Start({ scheduling: "manual", operatorId: "operator-1", dataDir, authToken: "t", backup: { backupRoot, intervalMs: MAX_BACKUP_INTERVAL_MS + 1, retainGenerations: 3 } });
    expect(!unsafe.ok && unsafe.error.code).toBe("INVALID_BACKUP_INTERVAL");
    const again = Must(await RainbaseHost.Start({ scheduling: "manual", operatorId: "operator-1", dataDir, authToken: "t" }));
    await again.Close();
  });

  it("refuses imports with stray files, entries escaping the generation, or a tampered manifest, and unknown generations", async (context) => {
    const scope = ScopeOf(context);
    const live = await BuildLiveSystem(scope);
    process.env[KEY_ENV] = Buffer.alloc(32, 7).toString("base64");
    const backup = new StateBackup({ dataDir: live.dataDir, backupRoot: live.backupRoot, retainGenerations: 3 });
    const manifest = Must(await backup.CreateGeneration());
    const importer = () => new StateBackup({ dataDir: scope.DataDir("rainbase-import-data-"), backupRoot: scope.DataDir("rainbase-import-root-"), retainGenerations: 3 });

    const stray = Must(backup.ExportEncrypted(manifest.generationId, scope.DataDir("rainbase-stray-"), KEY_ENV));
    writeFileSync(join(stray, "notes.txt"), "not encrypted");
    const strayImport = importer().ImportEncrypted(stray, KEY_ENV);
    expect(!strayImport.ok && strayImport.error.code).toBe("UNEXPECTED_EXPORT_FILE");

    const renamed = join(scope.DataDir("rainbase-renamed-"), "not-a-generation");
    mkdirSync(renamed);
    const renamedImport = importer().ImportEncrypted(renamed, KEY_ENV);
    expect(!renamedImport.ok && renamedImport.error.code).toBe("INVALID_EXPORT_DIRECTORY");

    const manifestPath = join(live.backupRoot, manifest.generationId, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, format: "someone-else/9" }));
    const tamperedManifest = backup.Restore(manifest.generationId, join(scope.DataDir("rainbase-restore-manifest-"), "data"));
    expect(!tamperedManifest.ok && tamperedManifest.error.code).toBe("INVALID_BACKUP_MANIFEST");
    const unknown = backup.Restore("gen-does-not-exist", join(scope.DataDir("rainbase-restore-unknown-"), "data"));
    expect(!unknown.ok && unknown.error.code).toBe("UNKNOWN_GENERATION");
    const unknownExport = backup.ExportEncrypted("gen-does-not-exist", scope.DataDir("rainbase-export-unknown-"), KEY_ENV);
    expect(!unknownExport.ok && unknownExport.error.code).toBe("UNKNOWN_GENERATION");
  });

  it("refuses to back up a data directory that has no ledger, and lists nothing for an absent backup root", async (context) => {
    const scope = ScopeOf(context);
    const empty = new StateBackup({ dataDir: scope.DataDir("rainbase-empty-data-"), backupRoot: join(scope.DataDir("rainbase-empty-parent-"), "backups"), retainGenerations: 3 });
    expect(Must(empty.ListGenerations())).toEqual([]);
    const result = await empty.CreateGeneration();
    expect(!result.ok && result.error.code).toBe("LEDGER_MISSING");
  });
});
