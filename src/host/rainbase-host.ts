import { timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { ArtifactStore } from "../artifacts/artifact-store.ts";
import { MissionCoordinator } from "../coordinator/mission-coordinator.ts";
import {
  RecoveryReconciler,
  type MissionRecoveryReport,
  type OmegaRecoveryControl,
  type OperationReconciler,
} from "../coordinator/recovery-reconciler.ts";
import { RunLogProjector } from "../events/run-log-projector.ts";
import { BackupScheduler, StateBackup, type BackupRun } from "../persistence/backup/state-backup.ts";
import { MissionLedger } from "../persistence/ledger/mission-ledger.ts";
import { OmegaRunner, type OmegaRoleSpec, type OmegaTextModelHandler } from "../runtime/omega/index.ts";
import {
  CreateSystemMonotonicClock,
  Err,
  MakeError,
  Ok,
  ParseBrandedId,
  SHA256Hex,
  type Actor,
  type Clock,
  type Digest,
  type RainbaseError,
  type Result,
} from "../state/index.ts";
import { ToolGateway, type ToolRegistration } from "../tools/gateway/index.ts";
import type { ControlRequest, ControlResponse } from "./control-protocol.ts";
import { ControlRequestSchema } from "./control-schema.ts";
import { DataDirLock } from "./data-dir-lock.ts";
import { MissionDriver } from "./mission-driver.ts";
import { MissionReportExecutor } from "./mission-report.ts";
import type { TaskExecutor } from "./task-executor.ts";

const MAX_REQUEST_BODY_BYTES = 1_048_576;
const MAX_REPORTED_ISSUES = 10;
const RECOVERY_ACTOR: Actor = { actorId: "rainbase-recovery", role: "coordinator" };
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_CONFLICT = 409;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_INTERNAL_ERROR = 500;

export interface RainbaseHostConfig {
  readonly dataDir: string;
  readonly operatorId: string;
  readonly runsDir?: string;
  readonly runId?: string;
  readonly socketPath?: string;
  readonly authToken: string;
  readonly clock?: Clock;
  readonly backup?: HostBackupConfig;
  readonly recovery?: HostRecoveryConfig;
  readonly runtime?: HostRuntimeConfig;
  readonly scheduling?: "continuous" | "manual";
}

export interface HostServices {
  readonly coordinator: MissionCoordinator;
  readonly gateway: ToolGateway;
  readonly omega: OmegaRunner;
}

export interface HostRuntimeConfig {
  readonly roles: readonly OmegaRoleSpec[];
  readonly crewConfigDigest: Digest;
  readonly modelHandlers: readonly OmegaTextModelHandler[];
  readonly workerId: string;
  readonly taskTimeoutMs: number;
  readonly tickIntervalMs: number;
  readonly shutdownGraceMs: number;
  readonly tools?: (services: HostServices) => readonly ToolRegistration[];
  readonly executors?: (services: HostServices) => readonly TaskExecutor[];
}

export const DEFAULT_RUNTIME: HostRuntimeConfig = {
  roles: [],
  crewConfigDigest: SHA256Hex("rainbase.crew/none"),
  modelHandlers: [],
  workerId: "host-worker-1",
  taskTimeoutMs: 300_000,
  tickIntervalMs: 1_000,
  shutdownGraceMs: 5_000,
};

export interface HostRecoveryConfig {
  readonly operations?: OperationReconciler;
  readonly omega?: OmegaRecoveryControl;
}

export interface HostBackupConfig {
  readonly backupRoot: string;
  readonly intervalMs: number;
  readonly retainGenerations: number;
}

function TokensMatch(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.byteLength !== actualBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function StatusForError(error: RainbaseError): number {
  switch (error.category) {
    case "invalid_input":
      return HTTP_BAD_REQUEST;
    case "authorization_violation":
      return HTTP_UNAUTHORIZED;
    case "domain_outcome":
    case "unknown_external":
    case "resource_limit":
      return HTTP_CONFLICT;
    case "arithmetic_error":
    case "integrity_failure":
    case "invariant_violation":
    case "persistence_failure":
    case "recoverable_external":
      return HTTP_INTERNAL_ERROR;
  }
}

export class RainbaseHost {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly coordinator: MissionCoordinator;
  readonly gateway: ToolGateway;
  readonly omega: OmegaRunner;
  readonly driver: MissionDriver;
  private readonly shutdownGraceMs: number;
  private readonly continuous: boolean;
  private readonly ledger: MissionLedger;
  private readonly lock: DataDirLock;
  private readonly clock: Clock;
  private readonly authToken: string;
  private readonly operator: Actor;
  private readonly server: Server;
  recoveryReports: readonly MissionRecoveryReport[] = [];
  readonly backupRuns: BackupRun[] = [];
  private backupScheduler: BackupScheduler | null = null;
  private closed = false;

  private constructor(
    dataDir: string,
    socketPath: string,
    coordinator: MissionCoordinator,
    services: { readonly gateway: ToolGateway; readonly omega: OmegaRunner; readonly driver: MissionDriver },
    runtime: { readonly shutdownGraceMs: number; readonly continuous: boolean },
    ledger: MissionLedger,
    lock: DataDirLock,
    clock: Clock,
    credentials: { readonly authToken: string; readonly operator: Actor },
    server: Server,
  ) {
    this.dataDir = dataDir;
    this.socketPath = socketPath;
    this.coordinator = coordinator;
    this.gateway = services.gateway;
    this.omega = services.omega;
    this.driver = services.driver;
    this.shutdownGraceMs = runtime.shutdownGraceMs;
    this.continuous = runtime.continuous;
    this.ledger = ledger;
    this.lock = lock;
    this.clock = clock;
    this.authToken = credentials.authToken;
    this.operator = credentials.operator;
    this.server = server;
  }

  static async Start(config: RainbaseHostConfig): Promise<Result<RainbaseHost>> {
    if (config.authToken.trim().length === 0) {
      return Err(MakeError("invalid_input", "MISSING_AUTH_TOKEN", "RainbaseHost requires a non-empty authToken"));
    }
    const operatorId = ParseBrandedId(config.operatorId, "ActorId");
    if (!operatorId.ok) {
      return Err(MakeError("invalid_input", "INVALID_OPERATOR_ID", "RainbaseHost requires a valid operator id bound to its token"));
    }
    const operator: Actor = { actorId: operatorId.value, role: "human" };
    const dataDir = resolve(config.dataDir);
    mkdirSync(dataDir, { recursive: true });
    const clock = config.clock ?? CreateSystemMonotonicClock();

    const lockResult = DataDirLock.Acquire(dataDir, clock.processIncarnation);
    if (!lockResult.ok) {
      return lockResult;
    }

    const ledgerPath = join(dataDir, "rainbase.sqlite");
    const ledgerResult = MissionLedger.Open(ledgerPath);
    if (!ledgerResult.ok) {
      lockResult.value.Release();
      return ledgerResult;
    }

    const artifactStore = new ArtifactStore(join(dataDir, "artifacts"));
    const runLog =
      config.runsDir !== undefined && config.runId !== undefined
        ? new RunLogProjector(join(resolve(config.runsDir), `${config.runId}.jsonl`))
        : undefined;

    const coordinator = new MissionCoordinator(
      runLog === undefined
        ? { ledger: ledgerResult.value, artifacts: artifactStore, clock }
        : { ledger: ledgerResult.value, artifacts: artifactStore, clock, runLog },
    );

    const runtime = config.runtime ?? DEFAULT_RUNTIME;
    const omegaResult = await OmegaRunner.Open({
      dataDir,
      coordinator,
      roles: runtime.roles,
      crewConfigDigest: runtime.crewConfigDigest,
      modelHandlers: runtime.modelHandlers,
      workerId: runtime.workerId,
      designatedRecoveryWorker: true,
      taskTimeoutMs: runtime.taskTimeoutMs,
    });
    if (!omegaResult.ok) {
      ledgerResult.value.Close();
      lockResult.value.Release();
      return omegaResult;
    }
    const omega = omegaResult.value;
    const release = (): void => {
      omega.Close();
      ledgerResult.value.Close();
      lockResult.value.Release();
    };
    const gateway = new ToolGateway(coordinator);
    const services: HostServices = { coordinator, gateway, omega };
    for (const tool of runtime.tools?.(services) ?? []) {
      const registered = gateway.RegisterTool(tool);
      if (!registered.ok) {
        release();
        return registered;
      }
    }
    const driver = MissionDriver.Create({
      coordinator,
      clock,
      executors: [new MissionReportExecutor(), ...(runtime.executors?.(services) ?? [])],
      tickIntervalMs: runtime.tickIntervalMs,
    });
    if (!driver.ok) {
      release();
      return driver;
    }

    const recovery = await new RecoveryReconciler({
      coordinator,
      actor: RECOVERY_ACTOR,
      operations: config.recovery?.operations ?? gateway,
      omega: config.recovery?.omega ?? omega,
    }).RecoverAll();
    if (!recovery.ok) {
      release();
      return recovery;
    }

    const socketPath = config.socketPath !== undefined ? resolve(config.socketPath) : join(dataDir, "rainbase.sock");
    if (existsSync(socketPath)) {
      unlinkSync(socketPath);
    }

    const holder: { host?: RainbaseHost } = {};
    const server = createServer((req, res) => {
      if (holder.host !== undefined) {
        void holder.host.HandleHttp(req, res);
      }
    });

    const host = new RainbaseHost(
      dataDir,
      socketPath,
      coordinator,
      { gateway, omega, driver: driver.value },
      { shutdownGraceMs: runtime.shutdownGraceMs, continuous: (config.scheduling ?? "continuous") === "continuous" },
      ledgerResult.value,
      lockResult.value,
      clock,
      { authToken: config.authToken, operator },
      server,
    );
    holder.host = host;
    host.recoveryReports = recovery.value;
    if (config.backup !== undefined) {
      const scheduler = BackupScheduler.Create(
        new StateBackup({ dataDir, backupRoot: config.backup.backupRoot, retainGenerations: config.backup.retainGenerations }),
        config.backup.intervalMs,
        (run) => {
          host.backupRuns.push(run);
        },
      );
      if (!scheduler.ok) {
        release();
        return scheduler;
      }
      await scheduler.value.RunNow();
      scheduler.value.Start();
      host.backupScheduler = scheduler.value;
    }

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(socketPath, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      chmodSync(socketPath, 0o600);
      if (host.continuous) {
        host.driver.Start();
      }
      return Ok(host);
    } catch (error: unknown) {
      await host.backupScheduler?.Stop();
      release();
      return Err(
        MakeError("persistence_failure", "HOST_LISTEN_FAILED", "Failed to bind RainbaseHost Unix socket", {
          socketPath,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  private MakeOkResponse<T>(data: T): ControlResponse<T> {
    const reading = this.clock.Read();
    return {
      ok: true,
      source: "ledger",
      wallClockUtc: reading.wallClockUtc,
      monotonicMs: reading.monotonicMs,
      incarnationId: reading.processIncarnation,
      data,
    };
  }

  private MakeErrResponse(error: RainbaseError): ControlResponse<never> {
    const reading = this.clock.Read();
    return {
      ok: false,
      wallClockUtc: reading.wallClockUtc,
      monotonicMs: reading.monotonicMs,
      incarnationId: reading.processIncarnation,
      error,
    };
  }

  private Authenticate(req: IncomingMessage): Result<Actor> {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      return Err(MakeError("authorization_violation", "MISSING_BEARER_TOKEN", "Missing Bearer authentication token"));
    }
    const token = authHeader.slice("Bearer ".length);
    if (!TokensMatch(this.authToken, token)) {
      return Err(MakeError("authorization_violation", "INVALID_BEARER_TOKEN", "Invalid authentication token"));
    }
    return Ok(this.operator);
  }

  private async HandleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("content-type", "application/json; charset=utf-8");

    if (req.method !== "POST" || req.url !== "/control") {
      res.statusCode = HTTP_METHOD_NOT_ALLOWED;
      res.end(JSON.stringify(this.MakeErrResponse(MakeError("invalid_input", "METHOD_NOT_ALLOWED", "Use POST /control"))));
      return;
    }

    const auth = this.Authenticate(req);
    if (!auth.ok) {
      res.statusCode = HTTP_UNAUTHORIZED;
      res.end(JSON.stringify(this.MakeErrResponse(auth.error)));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_REQUEST_BODY_BYTES) {
          res.statusCode = HTTP_PAYLOAD_TOO_LARGE;
          res.end(JSON.stringify(this.MakeErrResponse(MakeError("resource_limit", "BODY_TOO_LARGE", "Request body exceeds limit"))));
          return;
        }
        chunks.push(buf);
      }
    } catch {
      res.statusCode = HTTP_BAD_REQUEST;
      res.end(JSON.stringify(this.MakeErrResponse(MakeError("invalid_input", "REQUEST_READ_FAILED", "Failed to read request body"))));
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.statusCode = HTTP_BAD_REQUEST;
      res.end(JSON.stringify(this.MakeErrResponse(MakeError("invalid_input", "INVALID_JSON", "Malformed JSON body"))));
      return;
    }
    const parsed = ControlRequestSchema.safeParse(body);
    if (!parsed.success) {
      res.statusCode = HTTP_BAD_REQUEST;
      const issues = parsed.error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
      res.end(
        JSON.stringify(this.MakeErrResponse(MakeError("invalid_input", "INVALID_CONTROL_REQUEST", "Control request does not match the protocol", { issues }))),
      );
      return;
    }

    const result = this.Dispatch(parsed.data, auth.value);
    if (!result.ok) {
      res.statusCode = StatusForError(result.error);
      res.end(JSON.stringify(this.MakeErrResponse(result.error)));
      return;
    }
    res.statusCode = HTTP_OK;
    res.end(JSON.stringify(this.MakeOkResponse(result.value)));
  }

  private Dispatch(request: ControlRequest, actor: Actor): Result<unknown> {
    switch (request.action) {
      case "mission.create":
        return this.coordinator.CreateMission(request.payload, actor);
      case "mission.inspect":
        return this.coordinator.InspectMission(request.payload.missionId);
      case "mission.list":
        return this.coordinator.ListMissions(request.payload?.limit, request.payload?.offset);
      case "mission.start":
        return this.coordinator.LaunchMission(request.payload.missionId, actor);
      case "mission.pause":
        return this.coordinator.SuspendMission(request.payload.missionId, request.payload.reason, actor);
      case "mission.resume":
        return this.coordinator.ContinueMission(request.payload.missionId, actor);
      case "mission.cancel":
        return this.coordinator.CancelMission(request.payload.missionId, request.payload.reason, actor);
      case "mission.unblock":
        return this.coordinator.ClearMissionBlock(request.payload.missionId, request.payload.resolutionBasis, actor);
      case "mission.propose_revision":
        return this.coordinator.ProposeMissionRevision(request.payload.missionId, request.payload.proposal, actor);
      case "mission.revise":
        return this.coordinator.ApplyMissionRevision(request.payload.missionId, request.payload.revision, actor);
      case "mission.successor":
        return this.coordinator.ForkSuccessorMission(
          request.payload.predecessorMissionId,
          request.payload.input,
          request.payload.basis,
          actor,
        );
      case "task.list": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        return Ok(Object.values(mission.value.tasks));
      }
      case "task.inspect": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        const task = mission.value.tasks[request.payload.taskId];
        if (task === undefined) {
          return Err(MakeError("domain_outcome", "TASK_NOT_FOUND", `Task ${request.payload.taskId} not found`));
        }
        return Ok({
          task,
          attempts: Object.values(mission.value.attempts).filter((a) => a.taskId === task.taskId),
        });
      }
      case "approval.list": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        return Ok({
          needsHumanDecision: mission.value.needsHumanDecision,
          requests: Object.values(mission.value.approvalRequests),
          approvals: Object.values(mission.value.approvals),
          consumptions: mission.value.approvalConsumptions,
          revocations: mission.value.approvalRevocations,
        });
      }
      case "approval.decide":
        return this.coordinator.RecordHumanDecision(
          request.payload.missionId,
          {
            approvalId: request.payload.approvalId,
            requestId: request.payload.requestId,
            decision: request.payload.decision,
            expiresAtUtc: request.payload.expiresAtUtc,
          },
          actor,
        );
      case "approval.revoke":
        return this.coordinator.RevokeHumanDecision(
          request.payload.missionId,
          request.payload.revocationId,
          request.payload.approvalId,
          request.payload.reason,
          actor,
        );
      case "artifact.inspect": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        const artifact = mission.value.artifacts[request.payload.artifactId];
        if (artifact === undefined) {
          return Err(MakeError("domain_outcome", "ARTIFACT_NOT_FOUND", `Artifact ${request.payload.artifactId} not found`));
        }
        return Ok(artifact);
      }
      case "artifact.verify": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        const artifact = mission.value.artifacts[request.payload.artifactId];
        if (artifact === undefined) {
          return Err(MakeError("domain_outcome", "ARTIFACT_NOT_FOUND", `Artifact ${request.payload.artifactId} not found`));
        }
        const verified = this.coordinator.VerifyArtifact(artifact.digest);
        if (!verified.ok) return verified;
        return Ok({ artifactId: artifact.artifactId, digest: artifact.digest, verified: verified.value });
      }
      case "events.list":
        return this.coordinator.ListEvents(request.payload.missionId, request.payload.limit, request.payload.offset);
      case "session.status": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        return Ok({
          missionStatus: mission.value.status,
          needsHumanDecision: mission.value.needsHumanDecision,
          session: mission.value.session,
          scheduler: this.driver.State(),
        });
      }
      case "report.export": {
        const mission = this.coordinator.InspectMission(request.payload.missionId);
        if (!mission.ok) return mission;
        if (mission.value.finalReportArtifactId === null) {
          return Err(MakeError("domain_outcome", "NO_REPORT_ARTIFACT", "Mission does not have a committed report artifact"));
        }
        const artifact = mission.value.artifacts[mission.value.finalReportArtifactId];
        if (artifact === undefined) {
          return Err(MakeError("integrity_failure", "MISSING_REPORT_METADATA", "Report artifact metadata missing"));
        }
        const bytes = this.coordinator.ReadArtifactBytes(artifact.digest);
        if (!bytes.ok) return bytes;
        return Ok({
          artifactId: artifact.artifactId,
          digest: artifact.digest,
          mediaType: artifact.mediaType,
          contentUtf8: Buffer.from(bytes.value).toString("utf8"),
        });
      }
    }
  }

  async Close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.driver.Stop(this.shutdownGraceMs);
    await new Promise<void>((resolveClose) => {
      this.server.close(() => {
        resolveClose();
      });
    });
    if (this.backupScheduler !== null) {
      await this.backupScheduler.Stop();
      await this.backupScheduler.RunNow();
    }
    if (existsSync(this.socketPath)) {
      unlinkSync(this.socketPath);
    }
    this.omega.Close();
    this.ledger.Close();
    this.lock.Release();
  }
}
