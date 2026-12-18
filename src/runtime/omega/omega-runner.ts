import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createOmega,
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  SqliteOmegaDurableTaskJournalStore,
  type AgentSpec,
  type ContentPart,
  type DurableRunRecord,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolDefinition as OmegaToolDefinition,
} from "@future-agi/omega-core";
import type { MissionCoordinator } from "../../coordinator/mission-coordinator.ts";
import {
  Err,
  MakeError,
  Ok,
  type Actor,
  type AttemptId,
  type Digest,
  type MissionId,
  type Result,
  type TaskId,
} from "../../state/index.ts";

const OMEGA_CORE_VERSION = "1.4.2";
const DEFAULT_STALL_MARGIN_MS = 30_000;
const RUNTIME_ACTOR: Actor = { actorId: "omega-runner", role: "runtime" };
const UNFINISHED_RUN_STATUSES = ["queued", "running", "paused", "waiting_for_input"] as const;
const MAX_LISTED_RUNS = 10_000;

export interface OmegaRoleSpec {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly model: string;
  readonly instructions: string;
  readonly allowedToolNames: readonly string[];
}

export interface OmegaBridgedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly mutatesExternalState: boolean;
  Execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export interface OmegaTextModelHandler {
  readonly id: string;
  Generate(prompt: string, systemInstructions: string): Promise<string>;
}

export interface OmegaRunnerConfig {
  readonly dataDir: string;
  readonly coordinator: MissionCoordinator;
  readonly roles: readonly OmegaRoleSpec[];
  readonly crewConfigDigest: Digest;
  readonly tools?: readonly OmegaBridgedTool[];
  readonly modelHandlers?: readonly OmegaTextModelHandler[];
  readonly workerId: string;
  readonly designatedRecoveryWorker: boolean;
  readonly taskTimeoutMs: number;
  readonly stallMarginMs?: number;
}

export interface OmegaRunProvenance {
  readonly runtimeName: string;
  readonly runtimeVersion: string;
  readonly modelId: string;
  readonly roleId: string;
  readonly roleVersion: string;
  readonly crewConfigDigest: Digest;
  readonly unavailableFields: readonly string[];
}

export interface SubmitAttemptRunInput {
  readonly missionId: MissionId;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly roleId: string;
  readonly prompt: string;
  readonly maxDurationMs?: number;
}

export interface SubmittedOmegaRun {
  readonly omegaRunId: string;
  readonly status: string;
  readonly provenance: OmegaRunProvenance;
}

export interface OmegaRunObservation {
  readonly omegaRunId: string;
  readonly status: string;
  readonly outputText: string | null;
  readonly error: string | null;
  readonly checkpointCount: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

function ExtractContentText(content: string | ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .filter((part): part is Extract<ContentPart, { readonly type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function BuildCustomProvider(handler: OmegaTextModelHandler): ModelProvider {
  return {
    id: handler.id,
    supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      const systemEntry = request.messages.find((m) => m.role === "system");
      const systemMessage = systemEntry !== undefined ? ExtractContentText(systemEntry.content) : "";
      const userMessages = request.messages
        .filter((m) => m.role === "user")
        .map((m) => ExtractContentText(m.content))
        .join("\n");
      const content = await handler.Generate(userMessages, systemMessage);
      return { content };
    },
  };
}

function MapRunRecord(record: DurableRunRecord): OmegaRunObservation {
  const outputText = record.output !== undefined ? ExtractContentText(record.output.content) : null;
  return {
    omegaRunId: record.id,
    status: record.status,
    outputText,
    error: record.error ?? null,
    checkpointCount: record.checkpoints.length,
    metadata: record.metadata ?? {},
  };
}

export class OmegaRunner {
  readonly runsDbPath: string;
  readonly journalDbPath: string;
  readonly workerId: string;
  readonly recoverStaleAfterMs: number | undefined;
  private readonly coordinator: MissionCoordinator;
  private readonly crewConfigDigest: Digest;
  private readonly rolesById: ReadonlyMap<string, OmegaRoleSpec>;
  private readonly agentSpecsById: ReadonlyMap<string, AgentSpec>;
  private readonly runStore: SqliteDurableRunStore;
  private readonly journalStore: SqliteOmegaDurableTaskJournalStore;
  private readonly controller: DurableRunController;
  private readonly worker: DurableRunWorker;
  private closed = false;

  private constructor(
    runsDbPath: string,
    journalDbPath: string,
    workerId: string,
    recoverStaleAfterMs: number | undefined,
    coordinator: MissionCoordinator,
    crewConfigDigest: Digest,
    rolesById: ReadonlyMap<string, OmegaRoleSpec>,
    agentSpecsById: ReadonlyMap<string, AgentSpec>,
    runStore: SqliteDurableRunStore,
    journalStore: SqliteOmegaDurableTaskJournalStore,
    controller: DurableRunController,
    worker: DurableRunWorker,
  ) {
    this.runsDbPath = runsDbPath;
    this.journalDbPath = journalDbPath;
    this.workerId = workerId;
    this.recoverStaleAfterMs = recoverStaleAfterMs;
    this.coordinator = coordinator;
    this.crewConfigDigest = crewConfigDigest;
    this.rolesById = rolesById;
    this.agentSpecsById = agentSpecsById;
    this.runStore = runStore;
    this.journalStore = journalStore;
    this.controller = controller;
    this.worker = worker;
  }

  static async Open(config: OmegaRunnerConfig): Promise<Result<OmegaRunner>> {
    const resolvedDir = resolve(config.dataDir);
    mkdirSync(resolvedDir, { recursive: true });
    const runsDbPath = join(resolvedDir, "omega-runs.sqlite");
    const journalDbPath = join(resolvedDir, "omega-journal.sqlite");

    let runStore: SqliteDurableRunStore | undefined;
    let journalStore: SqliteOmegaDurableTaskJournalStore | undefined;
    try {
      runStore = await SqliteDurableRunStore.open(runsDbPath);
      journalStore = await SqliteOmegaDurableTaskJournalStore.open(journalDbPath);

      const registeredToolNames = new Set((config.tools ?? []).map((tool) => tool.name));
      const rolesById = new Map<string, OmegaRoleSpec>();
      const agentSpecsById = new Map<string, AgentSpec>();
      const agentSpecs: AgentSpec[] = [];

      for (const role of config.roles) {
        rolesById.set(role.id, role);
        const spec: AgentSpec = {
          id: role.id,
          name: role.name,
          version: role.version,
          instructions: role.instructions,
          model: role.model,
          tools: role.allowedToolNames.filter((toolName) => registeredToolNames.has(toolName)),
        };
        agentSpecsById.set(role.id, spec);
        agentSpecs.push(spec);
      }

      const omegaTools: OmegaToolDefinition[] = (config.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as JsonObject,
        sideEffect: tool.mutatesExternalState,
        async execute(input: JsonObject): Promise<JsonValue> {
          const result = await tool.Execute(input);
          return result as JsonValue;
        },
      }));

      const providers = (config.modelHandlers ?? []).map(BuildCustomProvider);
      const app = createOmega({
        agents: agentSpecs,
        tools: omegaTools,
        ...(providers.length > 0 ? { providers } : {}),
        journal: {
          store: journalStore,
          runId: config.workerId,
        },
      });

      const controller = new DurableRunController({
        runtime: app.runtime,
        store: runStore,
        maxRunDurationMs: config.taskTimeoutMs,
      });

      const recoverStaleAfterMs = config.designatedRecoveryWorker
        ? config.taskTimeoutMs + (config.stallMarginMs ?? DEFAULT_STALL_MARGIN_MS)
        : undefined;

      const worker = new DurableRunWorker({
        controller,
        workerId: config.workerId,
        ...(recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs } : {}),
      });

      return Ok(
        new OmegaRunner(
          runsDbPath,
          journalDbPath,
          config.workerId,
          recoverStaleAfterMs,
          config.coordinator,
          config.crewConfigDigest,
          rolesById,
          agentSpecsById,
          runStore,
          journalStore,
          controller,
          worker,
        ),
      );
    } catch (error: unknown) {
      journalStore?.close();
      runStore?.close();
      return Err(
        MakeError("persistence_failure", "OMEGA_RUNNER_OPEN_FAILED", "Failed to initialize OmegaRunner", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async SubmitAttemptRun(input: SubmitAttemptRunInput): Promise<Result<SubmittedOmegaRun>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    const role = this.rolesById.get(input.roleId);
    const agentSpec = this.agentSpecsById.get(input.roleId);
    if (role === undefined || agentSpec === undefined) {
      return Err(MakeError("invalid_input", "UNKNOWN_ROLE", `Role ${input.roleId} is not registered`));
    }

    const provenance: OmegaRunProvenance = {
      runtimeName: "@future-agi/omega-core",
      runtimeVersion: OMEGA_CORE_VERSION,
      modelId: role.model,
      roleId: role.id,
      roleVersion: role.version,
      crewConfigDigest: this.crewConfigDigest,
      unavailableFields: ["modelRevision"],
    };

    try {
      const record = await this.controller.submit(
        agentSpec,
        { input: input.prompt, sessionId: `${input.missionId}/${input.attemptId}` },
        {
          ...(input.maxDurationMs !== undefined ? { maxDurationMs: input.maxDurationMs } : {}),
          metadata: {
            missionId: input.missionId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            roleId: role.id,
            roleVersion: role.version,
            crewConfigDigest: this.crewConfigDigest,
          },
        },
      );

      const mapped = this.coordinator.RecordAuditEvent(
        input.missionId,
        RUNTIME_ACTOR,
        "omega_run_submitted",
        input.taskId,
        input.attemptId,
        {
          omegaRunId: record.id,
          provenance,
        },
      );
      if (!mapped.ok) {
        return mapped;
      }

      return Ok({
        omegaRunId: record.id,
        status: record.status,
        provenance,
      });
    } catch (error: unknown) {
      return Err(
        MakeError("recoverable_external", "OMEGA_SUBMIT_FAILED", "Failed to submit Omega durable run", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async RunNextQueued(): Promise<Result<OmegaRunObservation | null>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      const executed = await this.worker.runOnce();
      if (executed === undefined) {
        return Ok(null);
      }
      return Ok(MapRunRecord(executed));
    } catch (error: unknown) {
      return Err(
        MakeError("recoverable_external", "OMEGA_WORKER_RUN_FAILED", "Omega worker execution failed", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async InspectRun(omegaRunId: string): Promise<Result<OmegaRunObservation | null>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      const record = await this.runStore.get(omegaRunId);
      return Ok(record === undefined ? null : MapRunRecord(record));
    } catch (error: unknown) {
      return Err(
        MakeError("persistence_failure", "OMEGA_INSPECT_FAILED", "Failed to read Omega durable run", {
          omegaRunId,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async CancelRun(
    missionId: MissionId,
    taskId: TaskId,
    attemptId: AttemptId,
    omegaRunId: string,
    reason: string,
    actor: Actor,
  ): Promise<Result<OmegaRunObservation>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      const cancelled = await this.controller.cancel(omegaRunId, reason);
      this.coordinator.RecordAuditEvent(missionId, actor, "omega_run_cancelled", taskId, attemptId, {
        omegaRunId,
        reason,
      });
      return Ok(MapRunRecord(cancelled));
    } catch (error: unknown) {
      return Err(
        MakeError("recoverable_external", "OMEGA_CANCEL_FAILED", "Failed to cancel Omega durable run", {
          omegaRunId,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async ListUnfinishedRuns(): Promise<Result<readonly OmegaRunObservation[]>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      const runs: OmegaRunObservation[] = [];
      for (const status of UNFINISHED_RUN_STATUSES) {
        for (const record of await this.runStore.list(status)) {
          runs.push(MapRunRecord(record));
          if (runs.length > MAX_LISTED_RUNS) {
            return Err(MakeError("resource_limit", "TOO_MANY_OMEGA_RUNS", `More than ${String(MAX_LISTED_RUNS)} unfinished Omega runs`));
          }
        }
      }
      return Ok(runs.sort((left, right) => left.omegaRunId.localeCompare(right.omegaRunId)));
    } catch (error: unknown) {
      return Err(
        MakeError("persistence_failure", "OMEGA_LIST_FAILED", "Failed to list Omega durable runs", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async CancelForRecovery(omegaRunId: string, reason: string): Promise<Result<OmegaRunObservation>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      return Ok(MapRunRecord(await this.controller.cancel(omegaRunId, reason)));
    } catch (error: unknown) {
      return Err(
        MakeError("recoverable_external", "OMEGA_CANCEL_FAILED", "Failed to cancel Omega durable run", {
          omegaRunId,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async SaveJournalStep(input: {
    readonly idempotencyKey: string;
    readonly taskId: string;
    readonly epochId: string;
    readonly stepId: string;
    readonly result: unknown;
  }): Promise<Result<void>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      await this.journalStore.save({
        idempotencyKey: input.idempotencyKey,
        taskId: input.taskId,
        epochId: input.epochId,
        stepId: input.stepId,
        stepKind: "activity",
        status: "succeeded",
        result: input.result as JsonValue,
      });
      return Ok(undefined);
    } catch (error: unknown) {
      return Err(
        MakeError("persistence_failure", "OMEGA_JOURNAL_WRITE_FAILED", "Failed to save Omega journal step", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  async ReadJournalStep(idempotencyKey: string): Promise<Result<unknown>> {
    if (this.closed) {
      return Err(MakeError("persistence_failure", "OMEGA_RUNNER_CLOSED", "OmegaRunner is closed"));
    }
    try {
      const entry = await this.journalStore.get(idempotencyKey);
      return Ok(entry ?? null);
    } catch (error: unknown) {
      return Err(
        MakeError("persistence_failure", "OMEGA_JOURNAL_READ_FAILED", "Failed to read Omega journal step", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }

  Close(): void {
    if (!this.closed) {
      this.closed = true;
      this.journalStore.close();
      this.runStore.close();
    }
  }
}
