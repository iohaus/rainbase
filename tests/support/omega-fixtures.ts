import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import {
  OmegaRunner,
  type OmegaBridgedTool,
  type OmegaModelTurn,
  type OmegaModelTurnContext,
  type OmegaTextModelHandler,
} from "../../src/runtime/omega/index.ts";
import { SHA256Hex } from "../../src/state/index.ts";
import { Must } from "./recovery-fixtures.ts";

export const SCRIPTED_MODEL = "scripted/model";
export const WORKER_ROLE = "scripted-worker";
export const WRITE_KEY = "write-k1";
export const CHILD_TASK_TIMEOUT_MS = 1_500;
export const CHILD_STALL_MARGIN_MS = 300;

export type TurnScript = (context: OmegaModelTurnContext) => Promise<string | OmegaModelTurn>;

export function ScriptedModel(script: TurnScript): OmegaTextModelHandler {
  return {
    id: SCRIPTED_MODEL,
    Generate: (_prompt, _system, context) => script(context),
  };
}

export function CallWriteTool(): OmegaModelTurn {
  return { text: "", toolCalls: [{ id: "call-write-1", name: "record_write", arguments: { key: WRITE_KEY } }] };
}

export function WriteTool(logPath: string): OmegaBridgedTool {
  return {
    name: "record_write",
    description: "Record one write in the external system log",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false },
    mutatesExternalState: true,
    Execute(input) {
      const key = typeof input["key"] === "string" ? input["key"] : "missing";
      appendFileSync(logPath, `${key}\n`);
      return Promise.resolve({ written: key });
    },
  };
}

export function UnusedCommitTool(): OmegaBridgedTool {
  return {
    name: "commit_result",
    description: "Commit the task result in Rainbase",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutatesExternalState: false,
    Execute() {
      return Promise.reject(new Error("commit_result is not expected in this process"));
    },
  };
}

export function ExternalWrites(logPath: string): readonly string[] {
  return existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter((line) => line.length > 0) : [];
}

export interface RunnerOptions {
  readonly workerId: string;
  readonly designatedRecoveryWorker: boolean;
  readonly taskTimeoutMs: number;
  readonly stallMarginMs: number;
  readonly extraTools?: readonly OmegaBridgedTool[];
}

export async function OpenRunner(
  dataDir: string,
  coordinator: MissionCoordinator,
  model: OmegaTextModelHandler,
  logPath: string,
  options: RunnerOptions,
): Promise<OmegaRunner> {
  const tools = [WriteTool(logPath), ...(options.extraTools ?? [UnusedCommitTool()])];
  return Must(
    await OmegaRunner.Open({
      dataDir,
      coordinator,
      roles: [
        {
          id: WORKER_ROLE,
          name: "Scripted worker",
          version: "1.0.0",
          model: SCRIPTED_MODEL,
          instructions: "Follow the scripted turns.",
          allowedToolNames: tools.map((tool) => tool.name),
        },
      ],
      crewConfigDigest: SHA256Hex("scripted-crew"),
      tools,
      modelHandlers: [model],
      workerId: options.workerId,
      designatedRecoveryWorker: options.designatedRecoveryWorker,
      taskTimeoutMs: options.taskTimeoutMs,
      stallMarginMs: options.stallMarginMs,
    }),
  );
}
