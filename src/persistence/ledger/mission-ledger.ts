import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AsArtifactId,
  AsAttemptId,
  AsMissionId,
  AsMissionRevisionId,
  AsWorkerId,
  Err,
  MakeError,
  MissionStatusSchema,
  Ok,
  ValidateMissionConsistency,
  type ApprovalConsumption,
  type ApprovalRecord,
  type ApprovalRequest,
  type ApprovalRevocation,
  type ArtifactRecord,
  type AttemptRecord,
  type BudgetUsage,
  type ChangeRecord,
  type ExternalOperationRecord,
  type FindingRecord,
  type Mission,
  type MissionEvent,
  type MissionId,
  type MissionRevision,
  type PredecessorReference,
  type PropertyRecord,
  type Result,
  type RunPolicy,
  type RunSession,
  type SourceSnapshot,
  type SpecificationRecord,
  type TraceGraph,
  type TraceLink,
  type TraceNode,
  type TaskRecord,
  type VerificationRecord,
  type WaitDependency,
  type WorkerRecord,
  type WorkerStatus,
} from "../../state/index.ts";
import { CheckSqliteVersion } from "../sqlite-version.ts";
import { LEDGER_MIGRATION_V1_SQL, LEDGER_SCHEMA_VERSION } from "./schema.ts";

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const MAX_LIST_LIMIT = 1000;

const MAX_REPORTED_INTEGRITY_ROWS = 20;

export interface MissionSummary {
  readonly missionId: MissionId;
  readonly status: string;
  readonly currentRevisionId: string;
  readonly needsHumanDecision: boolean;
  readonly updatedAtUtc: string;
}

interface PayloadRow {
  readonly payload_json: string;
}

function LoadRecordMap<T>(
  db: DatabaseSync,
  sql: string,
  missionId: MissionId,
  keyOf: (item: T) => string,
): Record<string, T> {
  const rows = db.prepare(sql).all(missionId) as unknown as PayloadRow[];
  const map: Record<string, T> = {};
  for (const row of rows) {
    const item = JSON.parse(row.payload_json) as T;
    map[keyOf(item)] = item;
  }
  return map;
}

function LoadRecordList<T>(db: DatabaseSync, sql: string, missionId: MissionId): T[] {
  const rows = db.prepare(sql).all(missionId) as unknown as PayloadRow[];
  return rows.map((row) => JSON.parse(row.payload_json) as T);
}

export class MissionLedger {
  readonly databasePath: string;
  readonly sqliteVersion: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(databasePath: string, sqliteVersion: string, db: DatabaseSync) {
    this.databasePath = databasePath;
    this.sqliteVersion = sqliteVersion;
    this.db = db;
  }

  static Open(databasePath: string, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): Result<MissionLedger> {
    const resolvedPath = databasePath === ":memory:" ? ":memory:" : resolve(databasePath);
    if (resolvedPath !== ":memory:") {
      mkdirSync(dirname(resolvedPath), { recursive: true });
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(resolvedPath, { timeout: busyTimeoutMs });
      const versionRow = db.prepare("SELECT sqlite_version() AS version").get() as { version?: string } | undefined;
      const reportedVersion = versionRow?.version ?? "";
      const versionCheck = CheckSqliteVersion(reportedVersion);
      if (versionCheck.status !== "supported") {
        db.close();
        return Err(
          MakeError("persistence_failure", "UNSUPPORTED_SQLITE_VERSION", `SQLite version ${reportedVersion} is not supported`, {
            reportedVersion,
            checkStatus: versionCheck.status,
          }),
        );
      }

      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)};`);
      if (resolvedPath !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA synchronous = FULL;");
      }

      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(LEDGER_MIGRATION_V1_SQL);
        db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
          LEDGER_SCHEMA_VERSION,
          new Date().toISOString(),
        );
        db.exec("COMMIT;");
      } catch (migrationError: unknown) {
        db.exec("ROLLBACK;");
        throw migrationError;
      }

      return Ok(new MissionLedger(resolvedPath, reportedVersion, db));
    } catch (error: unknown) {
      db?.close();
      return Err(
        MakeError("persistence_failure", "LEDGER_OPEN_FAILED", "Failed to open MissionLedger", {
          databasePath: resolvedPath,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  GetPragmas(): { readonly journalMode: string; readonly synchronous: number; readonly foreignKeys: number } {
    const jm = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    const sync = this.db.prepare("PRAGMA synchronous").get() as { synchronous?: number } | undefined;
    const fk = this.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    return {
      journalMode: (jm?.journal_mode ?? "").toLowerCase(),
      synchronous: sync?.synchronous ?? -1,
      foreignKeys: fk?.foreign_keys ?? -1,
    };
  }

  CommitChange(mission: Mission, event: MissionEvent): Result<void> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "LEDGER_CLOSED", "MissionLedger is closed"));
    }
    const violations = ValidateMissionConsistency(mission);
    if (violations.length > 0) {
      return Err(
        MakeError("invariant_violation", "CONSISTENCY_VIOLATION_BEFORE_COMMIT", "Refusing to commit inconsistent mission", {
          violations,
        }),
      );
    }

    try {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        const lastSeqRow = this.db
          .prepare("SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM events WHERE mission_id = ?")
          .get(mission.missionId) as { max_seq?: number } | undefined;
        const expectedSeq = (lastSeqRow?.max_seq ?? 0) + 1;
        if (event.sequence !== expectedSeq) {
          throw new Error(`Event sequence mismatch: expected ${String(expectedSeq)}, got ${String(event.sequence)}`);
        }

        this.db
          .prepare(
            `INSERT INTO missions (
              mission_id, status, current_revision_id, predecessor_json, session_json,
              waiting_on_json, block_reason, needs_human_decision, final_report_artifact_id,
              budget_usage_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(mission_id) DO UPDATE SET
              status = excluded.status,
              current_revision_id = excluded.current_revision_id,
              predecessor_json = excluded.predecessor_json,
              session_json = excluded.session_json,
              waiting_on_json = excluded.waiting_on_json,
              block_reason = excluded.block_reason,
              needs_human_decision = excluded.needs_human_decision,
              final_report_artifact_id = excluded.final_report_artifact_id,
              budget_usage_json = excluded.budget_usage_json,
              updated_at = excluded.updated_at`,
          )
          .run(
            mission.missionId,
            mission.status,
            mission.currentRevisionId,
            mission.predecessor === null ? null : JSON.stringify(mission.predecessor),
            JSON.stringify(mission.session),
            mission.waitingOn === null ? null : JSON.stringify(mission.waitingOn),
            mission.blockReason,
            mission.needsHumanDecision ? 1 : 0,
            mission.finalReportArtifactId,
            JSON.stringify(mission.budgetUsage),
            event.wallClockUtc,
          );

        for (const rev of Object.values(mission.revisions)) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO mission_revisions (
                revision_id, mission_id, parent_revision_id, policy_id,
                crew_config_digest, approval_id, created_at, payload_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              rev.revisionId,
              mission.missionId,
              rev.parentRevisionId,
              rev.policyId,
              rev.crewConfigDigest,
              rev.approvalId,
              rev.createdAtUtc,
              JSON.stringify(rev),
            );
        }

        for (const policy of Object.values(mission.policies)) {
          this.db
            .prepare("INSERT OR IGNORE INTO policies (policy_id, mission_id, payload_json) VALUES (?, ?, ?)")
            .run(policy.policyId, mission.missionId, JSON.stringify(policy));
        }

        for (const snap of Object.values(mission.snapshots)) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO snapshots (
                snapshot_id, mission_id, repository, commit_sha, tree_digest, payload_json
              ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(snap.snapshotId, mission.missionId, snap.repository, snap.commit, snap.treeDigest, JSON.stringify(snap));
        }

        for (const task of Object.values(mission.tasks)) {
          this.db
            .prepare(
              `INSERT INTO tasks (
                task_id, mission_id, task_key, created_in_revision,
                status, committed_artifact_id, fence_counter, payload_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(mission_id, task_id) DO UPDATE SET
                status = excluded.status,
                committed_artifact_id = excluded.committed_artifact_id,
                fence_counter = excluded.fence_counter,
                payload_json = excluded.payload_json`,
            )
            .run(
              task.taskId,
              mission.missionId,
              task.taskKey,
              task.createdInRevision,
              task.status,
              task.committedArtifactId,
              task.fenceCounter,
              JSON.stringify(task),
            );
        }

        for (const task of Object.values(mission.tasks)) {
          for (const depId of task.dependencies) {
            this.db
              .prepare("INSERT OR IGNORE INTO task_dependencies (mission_id, task_id, dependency_task_id) VALUES (?, ?, ?)")
              .run(mission.missionId, task.taskId, depId);
          }
        }

        for (const attempt of Object.values(mission.attempts)) {
          this.db
            .prepare(
              `INSERT INTO attempts (
                attempt_id, mission_id, task_id, worker_id, fence, status, payload_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(mission_id, attempt_id) DO UPDATE SET
                status = excluded.status,
                payload_json = excluded.payload_json`,
            )
            .run(
              attempt.attemptId,
              mission.missionId,
              attempt.taskId,
              attempt.workerId,
              attempt.fence,
              attempt.status,
              JSON.stringify(attempt),
            );
        }

        for (const worker of Object.values(mission.workers)) {
          this.db
            .prepare(
              `INSERT INTO workers (worker_id, mission_id, status, active_attempt_id)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(mission_id, worker_id) DO UPDATE SET
                 status = excluded.status,
                 active_attempt_id = excluded.active_attempt_id`,
            )
            .run(worker.workerId, mission.missionId, worker.status, worker.activeAttemptId);
        }

        for (const artifact of Object.values(mission.artifacts)) {
          this.db
            .prepare(
              `INSERT INTO artifacts (
                artifact_id, mission_id, digest, media_type, size_bytes, status, payload_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(mission_id, artifact_id) DO UPDATE SET
                status = excluded.status,
                payload_json = excluded.payload_json`,
            )
            .run(
              artifact.artifactId,
              mission.missionId,
              artifact.digest,
              artifact.mediaType,
              artifact.sizeBytes,
              artifact.status,
              JSON.stringify(artifact),
            );
        }

        for (const spec of Object.values(mission.specifications)) {
          this.db
            .prepare(
              `INSERT INTO specifications (spec_id, mission_id, snapshot_id, artifact_id, superseded, payload_json)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(mission_id, spec_id) DO UPDATE SET
                 superseded = excluded.superseded,
                 payload_json = excluded.payload_json`,
            )
            .run(spec.specId, mission.missionId, spec.snapshotId, spec.artifactId, spec.superseded ? 1 : 0, JSON.stringify(spec));
        }

        for (const prop of Object.values(mission.properties)) {
          this.db
            .prepare(
              `INSERT INTO properties (property_id, mission_id, status, payload_json)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(mission_id, property_id) DO UPDATE SET
                 status = excluded.status,
                 payload_json = excluded.payload_json`,
            )
            .run(prop.propertyId, mission.missionId, prop.status, JSON.stringify(prop));
        }

        for (const ver of Object.values(mission.verifications)) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO verifications (verification_id, mission_id, property_id, status, payload_json)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(ver.verificationId, mission.missionId, ver.propertyId, ver.status, JSON.stringify(ver));
        }

        for (const finding of Object.values(mission.findings)) {
          this.db
            .prepare(
              `INSERT INTO findings (finding_id, mission_id, status, outcome, payload_json)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(mission_id, finding_id) DO UPDATE SET
                 status = excluded.status,
                 outcome = excluded.outcome,
                 payload_json = excluded.payload_json`,
            )
            .run(finding.findingId, mission.missionId, finding.status, finding.outcome, JSON.stringify(finding));
        }

        for (const change of Object.values(mission.changes)) {
          this.db
            .prepare(
              `INSERT INTO changes (change_id, mission_id, finding_id, status, candidate_commit, payload_json)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(mission_id, change_id) DO UPDATE SET
                 status = excluded.status,
                 candidate_commit = excluded.candidate_commit,
                 payload_json = excluded.payload_json`,
            )
            .run(
              change.changeId,
              mission.missionId,
              change.findingId,
              change.status,
              change.candidate?.commit ?? null,
              JSON.stringify(change),
            );
        }

        for (const op of Object.values(mission.externalOperations)) {
          this.db
            .prepare(
              `INSERT INTO external_operations (
                operation_id, mission_id, operation_key, task_id, attempt_id, status, payload_json
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(mission_id, operation_id) DO UPDATE SET
                status = excluded.status,
                payload_json = excluded.payload_json`,
            )
            .run(op.operationId, mission.missionId, op.operationKey, op.taskId, op.attemptId, op.status, JSON.stringify(op));
        }

        for (const req of Object.values(mission.approvalRequests)) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO approval_requests (request_id, mission_id, action_kind, scope_digest, payload_json)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(req.requestId, mission.missionId, req.actionKind, req.scopeDigest, JSON.stringify(req));
        }

        for (const app of Object.values(mission.approvals)) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO approvals (approval_id, mission_id, request_id, decision, payload_json)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(app.approvalId, mission.missionId, app.requestId, app.decision, JSON.stringify(app));
        }

        for (const use of mission.approvalConsumptions) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO approval_uses (use_id, mission_id, approval_id, event_id, payload_json)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(use.useId, mission.missionId, use.approvalId, use.eventId, JSON.stringify(use));
        }

        for (const rev of mission.approvalRevocations) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO approval_revocations (revocation_id, mission_id, approval_id, payload_json)
               VALUES (?, ?, ?, ?)`,
            )
            .run(rev.revocationId, mission.missionId, rev.approvalId, JSON.stringify(rev));
        }

        this.db
          .prepare(
            `INSERT INTO events (
              event_id, mission_id, sequence, revision_id, task_id, attempt_id,
              external_operation_id, actor_id, actor_role, kind, wall_clock_utc,
              monotonic_ms, clock_source, incarnation_id, causation_id,
              approval_id, previous_status, next_status, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            event.eventId,
            event.missionId,
            event.sequence,
            event.revisionId,
            event.taskId,
            event.attemptId,
            event.externalOperationId,
            event.actorId,
            event.actorRole,
            event.kind,
            event.wallClockUtc,
            event.monotonicMs,
            event.clockSource,
            event.incarnationId,
            event.causationId,
            event.approvalId,
            event.previousStatus,
            event.nextStatus,
            JSON.stringify(event),
          );

        this.db.exec("COMMIT;");
        return Ok(undefined);
      } catch (txError: unknown) {
        this.db.exec("ROLLBACK;");
        throw txError;
      }
    } catch (error: unknown) {
      return Err(
        MakeError("persistence_failure", "LEDGER_COMMIT_FAILED", "Atomic ledger commit failed", {
          missionId: mission.missionId,
          eventId: event.eventId,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  LoadMission(missionId: MissionId): Result<Mission> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "LEDGER_CLOSED", "MissionLedger is closed"));
    }
    const row = this.db
      .prepare(
        `SELECT mission_id, status, current_revision_id, predecessor_json, session_json,
                waiting_on_json, block_reason, needs_human_decision, final_report_artifact_id,
                budget_usage_json
         FROM missions WHERE mission_id = ?`,
      )
      .get(missionId) as
      | {
          mission_id: string;
          status: string;
          current_revision_id: string;
          predecessor_json: string | null;
          session_json: string;
          waiting_on_json: string | null;
          block_reason: string | null;
          needs_human_decision: number;
          final_report_artifact_id: string | null;
          budget_usage_json: string;
        }
      | undefined;

    if (row === undefined) {
      return Err(MakeError("domain_outcome", "MISSION_NOT_FOUND", `Mission ${missionId} not found`));
    }

    try {
      const statusParsed = MissionStatusSchema.safeParse(row.status);
      if (!statusParsed.success) {
        return Err(MakeError("integrity_failure", "CORRUPT_MISSION_STATUS", "Stored mission status is invalid"));
      }

      const workerRows = this.db
        .prepare("SELECT worker_id, status, active_attempt_id FROM workers WHERE mission_id = ?")
        .all(missionId) as { worker_id: string; status: string; active_attempt_id: string | null }[];
      const workers: Record<string, WorkerRecord> = {};
      for (const w of workerRows) {
        workers[w.worker_id] = {
          workerId: AsWorkerId(w.worker_id),
          status: w.status as WorkerStatus,
          activeAttemptId: w.active_attempt_id === null ? null : AsAttemptId(w.active_attempt_id),
        };
      }

      const mission: Mission = {
        missionId: AsMissionId(row.mission_id),
        status: statusParsed.data,
        predecessor: row.predecessor_json === null ? null : (JSON.parse(row.predecessor_json) as PredecessorReference),
        currentRevisionId: AsMissionRevisionId(row.current_revision_id),
        revisions: LoadRecordMap<MissionRevision>(
          this.db,
          "SELECT payload_json FROM mission_revisions WHERE mission_id = ?",
          missionId,
          (item) => item.revisionId,
        ),
        policies: LoadRecordMap<RunPolicy>(
          this.db,
          "SELECT payload_json FROM policies WHERE mission_id = ?",
          missionId,
          (item) => item.policyId,
        ),
        snapshots: LoadRecordMap<SourceSnapshot>(
          this.db,
          "SELECT payload_json FROM snapshots WHERE mission_id = ?",
          missionId,
          (item) => item.snapshotId,
        ),
        tasks: LoadRecordMap<TaskRecord>(
          this.db,
          "SELECT payload_json FROM tasks WHERE mission_id = ?",
          missionId,
          (item) => item.taskId,
        ),
        attempts: LoadRecordMap<AttemptRecord>(
          this.db,
          "SELECT payload_json FROM attempts WHERE mission_id = ?",
          missionId,
          (item) => item.attemptId,
        ),
        workers,
        artifacts: LoadRecordMap<ArtifactRecord>(
          this.db,
          "SELECT payload_json FROM artifacts WHERE mission_id = ?",
          missionId,
          (item) => item.artifactId,
        ),
        specifications: LoadRecordMap<SpecificationRecord>(
          this.db,
          "SELECT payload_json FROM specifications WHERE mission_id = ?",
          missionId,
          (item) => item.specId,
        ),
        properties: LoadRecordMap<PropertyRecord>(
          this.db,
          "SELECT payload_json FROM properties WHERE mission_id = ?",
          missionId,
          (item) => item.propertyId,
        ),
        approvalRequests: LoadRecordMap<ApprovalRequest>(
          this.db,
          "SELECT payload_json FROM approval_requests WHERE mission_id = ?",
          missionId,
          (item) => item.requestId,
        ),
        approvals: LoadRecordMap<ApprovalRecord>(
          this.db,
          "SELECT payload_json FROM approvals WHERE mission_id = ?",
          missionId,
          (item) => item.approvalId,
        ),
        approvalConsumptions: LoadRecordList<ApprovalConsumption>(
          this.db,
          "SELECT payload_json FROM approval_uses WHERE mission_id = ? ORDER BY use_id ASC",
          missionId,
        ),
        approvalRevocations: LoadRecordList<ApprovalRevocation>(
          this.db,
          "SELECT payload_json FROM approval_revocations WHERE mission_id = ? ORDER BY revocation_id ASC",
          missionId,
        ),
        verifications: LoadRecordMap<VerificationRecord>(
          this.db,
          "SELECT payload_json FROM verifications WHERE mission_id = ?",
          missionId,
          (item) => item.verificationId,
        ),
        findings: LoadRecordMap<FindingRecord>(
          this.db,
          "SELECT payload_json FROM findings WHERE mission_id = ?",
          missionId,
          (item) => item.findingId,
        ),
        changes: LoadRecordMap<ChangeRecord>(
          this.db,
          "SELECT payload_json FROM changes WHERE mission_id = ?",
          missionId,
          (item) => item.changeId,
        ),
        externalOperations: LoadRecordMap<ExternalOperationRecord>(
          this.db,
          "SELECT payload_json FROM external_operations WHERE mission_id = ?",
          missionId,
          (item) => item.operationId,
        ),
        events: LoadRecordList<MissionEvent>(
          this.db,
          "SELECT payload_json FROM events WHERE mission_id = ? ORDER BY sequence ASC",
          missionId,
        ),
        session: JSON.parse(row.session_json) as RunSession,
        waitingOn: row.waiting_on_json === null ? null : (JSON.parse(row.waiting_on_json) as WaitDependency),
        blockReason: row.block_reason,
        needsHumanDecision: row.needs_human_decision === 1,
        finalReportArtifactId: row.final_report_artifact_id === null ? null : AsArtifactId(row.final_report_artifact_id),
        budgetUsage: JSON.parse(row.budget_usage_json) as BudgetUsage,
      };

      const violations = ValidateMissionConsistency(mission);
      if (violations.length > 0) {
        return Err(
          MakeError("integrity_failure", "PERSISTED_CONSISTENCY_VIOLATION", "Loaded mission failed consistency checks", {
            violations,
          }),
        );
      }
      return Ok(mission);
    } catch (error: unknown) {
      return Err(
        MakeError("integrity_failure", "CORRUPT_MISSION_DATA", "Failed to reconstruct persisted mission", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  VerifyIntegrity(): Result<void> {
    try {
      const integrity = this.db.prepare("PRAGMA integrity_check").all() as { integrity_check?: string }[];
      const integrityMessages = integrity.map((row) => row.integrity_check ?? "").filter((message) => message !== "ok");
      if (integrityMessages.length > 0) {
        return Err(
          MakeError("integrity_failure", "LEDGER_INTEGRITY_CHECK_FAILED", "SQLite integrity check failed", {
            messages: integrityMessages.slice(0, MAX_REPORTED_INTEGRITY_ROWS),
          }),
        );
      }
      const foreignKeys = this.db.prepare("PRAGMA foreign_key_check").all();
      if (foreignKeys.length > 0) {
        return Err(
          MakeError("integrity_failure", "LEDGER_FOREIGN_KEY_VIOLATION", "Ledger has rows violating foreign keys", {
            count: foreignKeys.length,
          }),
        );
      }
      const gaps = this.db
        .prepare(
          `SELECT mission_id, COUNT(*) AS event_count, MIN(sequence) AS first_sequence, MAX(sequence) AS last_sequence
           FROM events GROUP BY mission_id
           HAVING MIN(sequence) <> 1 OR MAX(sequence) <> COUNT(*)
           ORDER BY mission_id ASC LIMIT ?`,
        )
        .all(MAX_REPORTED_INTEGRITY_ROWS) as { mission_id: string; event_count: number; first_sequence: number; last_sequence: number }[];
      if (gaps.length > 0) {
        return Err(
          MakeError("integrity_failure", "EVENT_SEQUENCE_GAP", "Mission event sequences are not contiguous", {
            missions: gaps.map((gap) => gap.mission_id),
          }),
        );
      }
      return Ok(undefined);
    } catch (error: unknown) {
      return Err(
        MakeError("persistence_failure", "LEDGER_INTEGRITY_UNREADABLE", "Could not run ledger integrity checks", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  ListMissions(limit = 100, offset = 0): Result<readonly MissionSummary[]> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_LIST_LIMIT);
    const safeOffset = Math.max(0, offset);
    const rows = this.db
      .prepare(
        `SELECT mission_id, status, current_revision_id, needs_human_decision, updated_at
         FROM missions
         ORDER BY mission_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(safeLimit, safeOffset) as {
      mission_id: string;
      status: string;
      current_revision_id: string;
      needs_human_decision: number;
      updated_at: string;
    }[];
    return Ok(
      rows.map((r) => ({
        missionId: AsMissionId(r.mission_id),
        status: r.status,
        currentRevisionId: r.current_revision_id,
        needsHumanDecision: r.needs_human_decision === 1,
        updatedAtUtc: r.updated_at,
      })),
    );
  }

  ListEvents(missionId: MissionId, limit = 200, offset = 0): Result<readonly MissionEvent[]> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_LIST_LIMIT);
    const safeOffset = Math.max(0, offset);
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM events
         WHERE mission_id = ?
         ORDER BY sequence ASC
         LIMIT ? OFFSET ?`,
      )
      .all(missionId, safeLimit, safeOffset) as unknown as PayloadRow[];
    try {
      return Ok(rows.map((r) => JSON.parse(r.payload_json) as MissionEvent));
    } catch (error: unknown) {
      return Err(
        MakeError("integrity_failure", "CORRUPT_EVENT_JSON", "Failed to parse persisted event JSON", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  SaveTraceGraph(graph: TraceGraph): Result<void> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "LEDGER_CLOSED", "MissionLedger is closed"));
    }
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const upsertNode = this.db.prepare(
        `INSERT INTO trace_nodes (node_id, mission_id, kind, snapshot_id, spec_revision_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(mission_id, node_id) DO UPDATE SET
           kind = excluded.kind,
           snapshot_id = excluded.snapshot_id,
           spec_revision_id = excluded.spec_revision_id,
           payload_json = excluded.payload_json`,
      );
      for (const nodeId of Object.keys(graph.nodes).sort((left, right) => left.localeCompare(right))) {
        const node = graph.nodes[nodeId];
        if (node === undefined) {
          continue;
        }
        upsertNode.run(
          node.nodeId,
          node.missionId,
          node.kind,
          node.snapshotId,
          node.specRevisionId,
          JSON.stringify(node),
        );
      }

      const upsertLink = this.db.prepare(
        `INSERT INTO trace_links (link_id, mission_id, kind, from_node_id, to_node_id, status, stale_reason, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mission_id, link_id) DO UPDATE SET
           kind = excluded.kind,
           from_node_id = excluded.from_node_id,
           to_node_id = excluded.to_node_id,
           status = excluded.status,
           stale_reason = excluded.stale_reason,
           payload_json = excluded.payload_json`,
      );
      for (const linkId of Object.keys(graph.links).sort((left, right) => left.localeCompare(right))) {
        const link = graph.links[linkId];
        if (link === undefined) {
          continue;
        }
        upsertLink.run(
          link.linkId,
          link.missionId,
          link.kind,
          link.fromNodeId,
          link.toNodeId,
          link.status,
          link.staleReason,
          JSON.stringify(link),
        );
      }
      this.db.exec("COMMIT");
      return Ok(undefined);
    } catch (error: unknown) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        return Err(
          MakeError("persistence_failure", "TRACE_SAVE_FAILED", "Failed to save trace graph and rollback transaction", {
            reason: error instanceof Error ? error.message : "unknown",
          }),
        );
      }
      return Err(
        MakeError("persistence_failure", "TRACE_SAVE_FAILED", "Failed to save trace graph", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  LoadTraceGraph(missionId: MissionId): Result<TraceGraph> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "LEDGER_CLOSED", "MissionLedger is closed"));
    }
    try {
      const nodeRows = this.db
        .prepare("SELECT payload_json FROM trace_nodes WHERE mission_id = ? ORDER BY node_id ASC")
        .all(missionId) as unknown as PayloadRow[];
      const linkRows = this.db
        .prepare("SELECT payload_json FROM trace_links WHERE mission_id = ? ORDER BY link_id ASC")
        .all(missionId) as unknown as PayloadRow[];
      const nodes: Record<string, TraceNode> = {};
      for (const row of nodeRows) {
        const parsed = JSON.parse(row.payload_json) as TraceNode;
        nodes[parsed.nodeId] = parsed;
      }
      const links: Record<string, TraceLink> = {};
      for (const row of linkRows) {
        const parsed = JSON.parse(row.payload_json) as TraceLink;
        links[parsed.linkId] = parsed;
      }
      return Ok({ missionId, nodes, links });
    } catch (error: unknown) {
      return Err(
        MakeError("integrity_failure", "CORRUPT_TRACE_JSON", "Failed to parse persisted trace graph JSON", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  Close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
