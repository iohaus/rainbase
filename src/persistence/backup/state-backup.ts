import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ArtifactStore } from "../../artifacts/artifact-store.ts";
import { AsDigest, Err, MakeError, Ok, ParseDigest, type Digest, type Result } from "../../state/index.ts";
import { MissionLedger } from "../ledger/mission-ledger.ts";

export const LEDGER_FILE = "rainbase.sqlite";
export const DATABASE_FILES = [LEDGER_FILE, "omega-runs.sqlite", "omega-journal.sqlite"] as const;
export const MIN_RETAINED_GENERATIONS = 3;
export const MAX_BACKUP_INTERVAL_MS = 15 * 60 * 1_000;

const MANIFEST_FILE = "manifest.json";
const GENERATION_PREFIX = "gen-";
const TEMP_PREFIX = ".tmp-";
const MANIFEST_FORMAT = "rainbase-backup/1";
const MISSION_PAGE_SIZE = 100;
const MAX_MISSION_PAGES = 1_000;
const MAX_TABLES = 200;
const ENCRYPTION_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const ENCRYPTED_SUFFIX = ".enc";
const SNAPSHOT_SEMANTICS =
  "Each database is an individually consistent online backup taken at its own time; together they are not one atomic cross-database snapshot. The Rainbase ledger is authoritative on restore.";

const DatabaseEntrySchema = z.strictObject({
  file: z.string().min(1),
  snapshotAtUtc: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  sqliteVersion: z.string().min(1),
  tableRowCounts: z.record(z.string(), z.number().int().nonnegative()),
});

const MissionWatermarkSchema = z.strictObject({
  missionId: z.string().min(1),
  status: z.string().min(1),
  lastEventSequence: z.number().int().nonnegative(),
  committedTasks: z.array(z.strictObject({ taskId: z.string(), artifactId: z.string() })),
  attemptRuns: z.array(z.strictObject({ attemptId: z.string(), omegaRunId: z.string() })),
  operations: z.array(z.strictObject({ operationId: z.string(), operationKey: z.string(), status: z.string() })),
});

const ManifestSchema = z.strictObject({
  format: z.literal(MANIFEST_FORMAT),
  generationId: z.string().min(1),
  createdAtUtc: z.string().min(1),
  semantics: z.string(),
  databases: z.array(DatabaseEntrySchema),
  missions: z.array(MissionWatermarkSchema),
  artifacts: z.array(z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/), mediaType: z.string().min(1), sizeBytes: z.number().int().nonnegative() })),
});

export type BackupManifest = z.infer<typeof ManifestSchema>;
export type MissionWatermark = z.infer<typeof MissionWatermarkSchema>;

export interface RestoreReport {
  readonly generationId: string;
  readonly databasesRestored: readonly string[];
  readonly artifactsRestored: number;
  readonly missions: readonly MissionWatermark[];
  readonly durationMs: number;
}

export interface StateBackupConfig {
  readonly dataDir: string;
  readonly backupRoot: string;
  readonly retainGenerations: number;
}

function DigestFile(path: string): Digest {
  return AsDigest(createHash("sha256").update(readFileSync(path)).digest("hex"));
}

function Failure(code: string, message: string, error: unknown): Result<never> {
  return Err(MakeError("persistence_failure", code, message, { reason: error instanceof Error ? error.message : "unknown" }));
}

function QuoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function InspectDatabase(path: string): Result<{ readonly sqliteVersion: string; readonly tableRowCounts: Record<string, number> }> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check?: string }[];
    if (integrity.some((row) => row.integrity_check !== "ok")) {
      return Err(MakeError("integrity_failure", "BACKUP_DATABASE_CORRUPT", `Database copy ${path} failed its integrity check`));
    }
    const version = db.prepare("SELECT sqlite_version() AS version").get() as { version?: string } | undefined;
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ?")
      .all(MAX_TABLES) as { name: string }[];
    const tableRowCounts: Record<string, number> = {};
    for (const table of tables) {
      const counted = db.prepare(`SELECT COUNT(*) AS count FROM ${QuoteIdentifier(table.name)}`).get() as { count?: number } | undefined;
      tableRowCounts[table.name] = counted?.count ?? 0;
    }
    return Ok({ sqliteVersion: version?.version ?? "unknown", tableRowCounts });
  } finally {
    db.close();
  }
}

function ReadLedgerWatermarks(ledgerPath: string): Result<{ readonly missions: MissionWatermark[]; readonly artifacts: BackupManifest["artifacts"] }> {
  const opened = MissionLedger.Open(ledgerPath);
  if (!opened.ok) {
    return opened;
  }
  const ledger = opened.value;
  try {
    const missions: MissionWatermark[] = [];
    const artifacts = new Map<string, BackupManifest["artifacts"][number]>();
    for (let page = 0; page < MAX_MISSION_PAGES; page += 1) {
      const summaries = ledger.ListMissions(MISSION_PAGE_SIZE, page * MISSION_PAGE_SIZE);
      if (!summaries.ok) {
        return summaries;
      }
      for (const summary of summaries.value) {
        const loaded = ledger.LoadMission(summary.missionId);
        if (!loaded.ok) {
          return loaded;
        }
        const mission = loaded.value;
        for (const artifact of Object.values(mission.artifacts)) {
          if (artifact.status === "durable") {
            artifacts.set(artifact.digest, { digest: artifact.digest, mediaType: artifact.mediaType, sizeBytes: artifact.sizeBytes });
          }
        }
        missions.push({
          missionId: mission.missionId,
          status: mission.status,
          lastEventSequence: mission.events.length,
          committedTasks: Object.values(mission.tasks)
            .filter((task) => task.status === "committed" && task.committedArtifactId !== null)
            .map((task) => ({ taskId: task.taskId, artifactId: task.committedArtifactId ?? "" }))
            .sort((left, right) => left.taskId.localeCompare(right.taskId)),
          attemptRuns: mission.events
            .filter((event) => event.kind === "omega_run_submitted" && event.attemptId !== null && typeof event.details["omegaRunId"] === "string")
            .map((event) => ({ attemptId: event.attemptId ?? "", omegaRunId: String(event.details["omegaRunId"]) })),
          operations: Object.values(mission.externalOperations)
            .map((operation) => ({ operationId: operation.operationId, operationKey: operation.operationKey, status: operation.status }))
            .sort((left, right) => left.operationId.localeCompare(right.operationId)),
        });
      }
      if (summaries.value.length < MISSION_PAGE_SIZE) {
        return Ok({ missions, artifacts: [...artifacts.values()].sort((left, right) => left.digest.localeCompare(right.digest)) });
      }
    }
    return Err(MakeError("resource_limit", "TOO_MANY_MISSIONS", "Backup stopped after the maximum number of mission pages"));
  } finally {
    ledger.Close();
  }
}

function CopyArtifacts(sourceDir: string, targetDir: string, artifacts: BackupManifest["artifacts"]): Result<number> {
  const source = new ArtifactStore(sourceDir);
  const target = new ArtifactStore(targetDir);
  for (const artifact of artifacts) {
    const digest = ParseDigest(artifact.digest);
    if (!digest.ok) {
      return digest;
    }
    const bytes = source.Read(digest.value);
    if (!bytes.ok) {
      return bytes;
    }
    const published = target.Publish(bytes.value, artifact.mediaType, {
      maxArtifactBytes: Math.max(1, bytes.value.byteLength),
      allowedMediaTypes: [artifact.mediaType],
    });
    if (!published.ok) {
      return published;
    }
    if (published.value.digest !== artifact.digest) {
      return Err(MakeError("integrity_failure", "ARTIFACT_COPY_MISMATCH", `Copied artifact ${artifact.digest} changed digest`));
    }
  }
  return Ok(artifacts.length);
}

function ReadManifest(generationDir: string): Result<BackupManifest> {
  try {
    const parsed = ManifestSchema.safeParse(JSON.parse(readFileSync(join(generationDir, MANIFEST_FILE), "utf8")) as unknown);
    if (!parsed.success) {
      return Err(MakeError("integrity_failure", "INVALID_BACKUP_MANIFEST", "Backup manifest failed validation"));
    }
    return Ok(parsed.data);
  } catch (error: unknown) {
    return Failure("BACKUP_MANIFEST_UNREADABLE", "Backup manifest could not be read", error);
  }
}

function VerifyGeneration(generationDir: string, manifest: BackupManifest): Result<void> {
  for (const database of manifest.databases) {
    const path = join(generationDir, database.file);
    if (!existsSync(path) || DigestFile(path) !== database.sha256) {
      return Err(MakeError("integrity_failure", "BACKUP_DATABASE_DIGEST_MISMATCH", `Database ${database.file} does not match the manifest`));
    }
    const inspected = InspectDatabase(path);
    if (!inspected.ok) {
      return inspected;
    }
  }
  const store = new ArtifactStore(join(generationDir, "artifacts"));
  for (const artifact of manifest.artifacts) {
    const digest = ParseDigest(artifact.digest);
    if (!digest.ok) {
      return digest;
    }
    const verified = store.Verify(digest.value);
    if (!verified.ok) {
      return verified;
    }
  }
  return Ok(undefined);
}

function ListFiles(root: string): string[] {
  const files: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir === undefined) {
      break;
    }
    for (const name of readdirSync(dir).sort((left, right) => left.localeCompare(right))) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        pending.push(path);
      } else if (stat.isFile()) {
        files.push(path);
      }
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function LoadKey(keyEnvName: string): Result<Buffer> {
  const raw = process.env[keyEnvName];
  const key = raw === undefined ? Buffer.alloc(0) : Buffer.from(raw, "base64");
  if (key.byteLength !== ENCRYPTION_KEY_BYTES) {
    return Err(MakeError("invalid_input", "INVALID_BACKUP_KEY", `${keyEnvName} must hold a base64-encoded 32-byte key`));
  }
  return Ok(key);
}

export class StateBackup {
  private readonly config: StateBackupConfig;

  constructor(config: StateBackupConfig) {
    this.config = { ...config, dataDir: resolve(config.dataDir), backupRoot: resolve(config.backupRoot) };
  }

  ValidateConfig(): Result<void> {
    if (!Number.isSafeInteger(this.config.retainGenerations) || this.config.retainGenerations < MIN_RETAINED_GENERATIONS) {
      return Err(MakeError("invalid_input", "TOO_FEW_RETAINED_GENERATIONS", `At least ${String(MIN_RETAINED_GENERATIONS)} generations must be kept`));
    }
    const rel = relative(this.config.dataDir, this.config.backupRoot);
    if (rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep))) {
      return Err(MakeError("invalid_input", "BACKUP_INSIDE_DATA_DIR", "Backups must be kept outside the data directory"));
    }
    return Ok(undefined);
  }

  async CreateGeneration(): Promise<Result<BackupManifest>> {
    const valid = this.ValidateConfig();
    if (!valid.ok) {
      return valid;
    }
    const createdAtUtc = new Date().toISOString();
    const generationId = `${GENERATION_PREFIX}${createdAtUtc.replace(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`;
    const tempDir = join(this.config.backupRoot, `${TEMP_PREFIX}${generationId}`);
    try {
      mkdirSync(tempDir, { recursive: true });
      const snapshots: { readonly file: string; readonly snapshotAtUtc: string }[] = [];
      for (const file of DATABASE_FILES) {
        const source = join(this.config.dataDir, file);
        if (!existsSync(source)) {
          if (file === LEDGER_FILE) {
            return Err(MakeError("invalid_input", "LEDGER_MISSING", "The data directory has no Rainbase ledger"));
          }
          continue;
        }
        const snapshotAtUtc = new Date().toISOString();
        const db = new DatabaseSync(source, { readOnly: true });
        try {
          await backup(db, join(tempDir, file));
        } finally {
          db.close();
        }
        snapshots.push({ file, snapshotAtUtc });
      }
      const watermarks = ReadLedgerWatermarks(join(tempDir, LEDGER_FILE));
      if (!watermarks.ok) {
        return watermarks;
      }
      for (const suffix of ["-wal", "-shm"]) {
        rmSync(join(tempDir, `${LEDGER_FILE}${suffix}`), { force: true });
      }
      const databases: BackupManifest["databases"] = [];
      for (const snapshot of snapshots) {
        const path = join(tempDir, snapshot.file);
        const inspected = InspectDatabase(path);
        if (!inspected.ok) {
          return inspected;
        }
        databases.push({ ...snapshot, sha256: DigestFile(path), sizeBytes: lstatSync(path).size, ...inspected.value });
      }
      const copied = CopyArtifacts(join(this.config.dataDir, "artifacts"), join(tempDir, "artifacts"), watermarks.value.artifacts);
      if (!copied.ok) {
        return copied;
      }
      const manifest: BackupManifest = {
        format: MANIFEST_FORMAT,
        generationId,
        createdAtUtc,
        semantics: SNAPSHOT_SEMANTICS,
        databases,
        missions: watermarks.value.missions,
        artifacts: watermarks.value.artifacts,
      };
      writeFileSync(join(tempDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
      const verified = VerifyGeneration(tempDir, manifest);
      if (!verified.ok) {
        return verified;
      }
      renameSync(tempDir, join(this.config.backupRoot, generationId));
      const pruned = this.Prune();
      return pruned.ok ? Ok(manifest) : pruned;
    } catch (error: unknown) {
      return Failure("BACKUP_FAILED", "Backup generation could not be created", error);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  ListGenerations(): Result<readonly string[]> {
    if (!existsSync(this.config.backupRoot)) {
      return Ok([]);
    }
    return Ok(
      readdirSync(this.config.backupRoot)
        .filter((name) => name.startsWith(GENERATION_PREFIX) && existsSync(join(this.config.backupRoot, name, MANIFEST_FILE)))
        .sort((left, right) => left.localeCompare(right)),
    );
  }

  private Prune(): Result<void> {
    const generations = this.ListGenerations();
    if (!generations.ok) {
      return generations;
    }
    const excess = generations.value.length - this.config.retainGenerations;
    for (const generation of generations.value.slice(0, Math.max(0, excess))) {
      rmSync(join(this.config.backupRoot, generation), { recursive: true, force: true });
    }
    return Ok(undefined);
  }

  private GenerationDir(generationId: string): Result<string> {
    const generations = this.ListGenerations();
    if (!generations.ok) {
      return generations;
    }
    if (!generations.value.includes(generationId)) {
      return Err(MakeError("invalid_input", "UNKNOWN_GENERATION", `Backup generation ${generationId} does not exist`));
    }
    return Ok(join(this.config.backupRoot, generationId));
  }

  Restore(generationId: string, targetDataDir: string): Result<RestoreReport> {
    const started = performance.now();
    const generationDir = this.GenerationDir(generationId);
    if (!generationDir.ok) {
      return generationDir;
    }
    const target = resolve(targetDataDir);
    if (existsSync(target) && readdirSync(target).length > 0) {
      return Err(MakeError("invalid_input", "RESTORE_TARGET_NOT_EMPTY", "Restore needs an empty or new data directory"));
    }
    const manifest = ReadManifest(generationDir.value);
    if (!manifest.ok) {
      return manifest;
    }
    const verified = VerifyGeneration(generationDir.value, manifest.value);
    if (!verified.ok) {
      return verified;
    }
    try {
      mkdirSync(target, { recursive: true });
      for (const database of manifest.value.databases) {
        copyFileSync(join(generationDir.value, database.file), join(target, database.file));
        if (DigestFile(join(target, database.file)) !== database.sha256) {
          return Err(MakeError("integrity_failure", "RESTORED_DATABASE_MISMATCH", `Restored ${database.file} does not match the manifest`));
        }
      }
      const copied = CopyArtifacts(join(generationDir.value, "artifacts"), join(target, "artifacts"), manifest.value.artifacts);
      if (!copied.ok) {
        return copied;
      }
      const restoredWatermarks = ReadLedgerWatermarks(join(target, LEDGER_FILE));
      if (!restoredWatermarks.ok) {
        return restoredWatermarks;
      }
      if (JSON.stringify(restoredWatermarks.value.missions) !== JSON.stringify(manifest.value.missions)) {
        return Err(MakeError("integrity_failure", "RESTORED_WATERMARK_MISMATCH", "Restored ledger does not match the generation's watermarks"));
      }
      return Ok({
        generationId,
        databasesRestored: manifest.value.databases.map((database) => database.file),
        artifactsRestored: copied.value,
        missions: manifest.value.missions,
        durationMs: Math.round(performance.now() - started),
      });
    } catch (error: unknown) {
      return Failure("RESTORE_FAILED", "Backup generation could not be restored", error);
    }
  }

  ExportEncrypted(generationId: string, destinationRoot: string, keyEnvName: string): Result<string> {
    const generationDir = this.GenerationDir(generationId);
    if (!generationDir.ok) {
      return generationDir;
    }
    const key = LoadKey(keyEnvName);
    if (!key.ok) {
      return key;
    }
    const finalDir = join(resolve(destinationRoot), generationId);
    const tempDir = join(resolve(destinationRoot), `${TEMP_PREFIX}${generationId}`);
    try {
      for (const file of ListFiles(generationDir.value)) {
        const name = relative(generationDir.value, file).split(sep).join("/");
        const iv = randomBytes(GCM_IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", key.value, iv);
        cipher.setAAD(Buffer.from(name, "utf8"));
        const body = Buffer.concat([cipher.update(readFileSync(file)), cipher.final()]);
        const out = join(tempDir, `${name}${ENCRYPTED_SUFFIX}`);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, Buffer.concat([iv, cipher.getAuthTag(), body]));
      }
      renameSync(tempDir, finalDir);
      return Ok(finalDir);
    } catch (error: unknown) {
      return Failure("BACKUP_EXPORT_FAILED", "Encrypted export failed", error);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  ImportEncrypted(exportedGenerationDir: string, keyEnvName: string): Result<string> {
    const key = LoadKey(keyEnvName);
    if (!key.ok) {
      return key;
    }
    const source = resolve(exportedGenerationDir);
    const generationId = source.split(sep).at(-1) ?? "";
    if (!generationId.startsWith(GENERATION_PREFIX)) {
      return Err(MakeError("invalid_input", "INVALID_EXPORT_DIRECTORY", "Exported generation directory has an unexpected name"));
    }
    const finalDir = join(this.config.backupRoot, generationId);
    const tempDir = join(this.config.backupRoot, `${TEMP_PREFIX}${generationId}`);
    try {
      for (const file of ListFiles(source)) {
        const relativeName = relative(source, file).split(sep).join("/");
        if (!relativeName.endsWith(ENCRYPTED_SUFFIX)) {
          return Err(MakeError("integrity_failure", "UNEXPECTED_EXPORT_FILE", `Unexpected file ${relativeName} in export`));
        }
        const name = relativeName.slice(0, -ENCRYPTED_SUFFIX.length);
        const data = readFileSync(file);
        const decipher = createDecipheriv("aes-256-gcm", key.value, data.subarray(0, GCM_IV_BYTES));
        decipher.setAAD(Buffer.from(name, "utf8"));
        decipher.setAuthTag(data.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES));
        const plain = Buffer.concat([decipher.update(data.subarray(GCM_IV_BYTES + GCM_TAG_BYTES)), decipher.final()]);
        const out = join(tempDir, name);
        if (relative(tempDir, out).startsWith("..")) {
          return Err(MakeError("integrity_failure", "EXPORT_PATH_ESCAPE", `Export entry ${name} escapes the generation`));
        }
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, plain);
      }
      const manifest = ReadManifest(tempDir);
      if (!manifest.ok) {
        return manifest;
      }
      const verified = VerifyGeneration(tempDir, manifest.value);
      if (!verified.ok) {
        return verified;
      }
      renameSync(tempDir, finalDir);
      return Ok(generationId);
    } catch (error: unknown) {
      return Err(
        MakeError("integrity_failure", "BACKUP_IMPORT_FAILED", "Encrypted generation could not be decrypted or verified", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export interface BackupRun {
  readonly result: Result<BackupManifest>;
  readonly finishedAtUtc: string;
}

export class BackupScheduler {
  private readonly backupTarget: StateBackup;
  private readonly intervalMs: number;
  private readonly onRun: (run: BackupRun) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  private constructor(backupTarget: StateBackup, intervalMs: number, onRun: (run: BackupRun) => void) {
    this.backupTarget = backupTarget;
    this.intervalMs = intervalMs;
    this.onRun = onRun;
  }

  static Create(backupTarget: StateBackup, intervalMs: number, onRun: (run: BackupRun) => void): Result<BackupScheduler> {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > MAX_BACKUP_INTERVAL_MS) {
      return Err(MakeError("invalid_input", "INVALID_BACKUP_INTERVAL", "Backup interval must be a positive number of milliseconds up to 15 minutes"));
    }
    const valid = backupTarget.ValidateConfig();
    return valid.ok ? Ok(new BackupScheduler(backupTarget, intervalMs, onRun)) : valid;
  }

  Start(): void {
    this.timer ??= setInterval(() => {
      void this.RunNow();
    }, this.intervalMs);
  }

  async RunNow(): Promise<void> {
    if (this.running !== null) {
      await this.running;
      return;
    }
    this.running = this.backupTarget.CreateGeneration().then((result) => {
      this.onRun({ result, finishedAtUtc: new Date().toISOString() });
    });
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  async Stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.running !== null) {
      await this.running;
    }
  }
}
