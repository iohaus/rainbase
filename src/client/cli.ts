#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import process from "node:process";
import type { ControlRequest, ControlResponse } from "../host/control-protocol.ts";
import { ControlRequestSchema } from "../host/control-schema.ts";
import { ControlClient } from "./control-client.ts";

const DEFAULT_SOCKET = "./data/rainbase.sock";
const MAX_JSON_FILE_BYTES = 1_048_576;
const MAX_REPORTED_ISSUES = 10;
const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
const JSON_INDENT = 2;

export const USAGE = `usage: rainbase <command> [arguments]

  missions                                   list missions
  inspect <mission>                          show a mission
  status <mission>                           show mission state and the scheduler
  tasks <mission>                            list tasks
  events <mission> [limit]                   list events
  approvals <mission>                        list approval requests and decisions
  report <mission>                           export the final report
  create <definition.json>                   create a mission from a definition file
  start <mission>                            start a created mission
  pause <mission> <reason>                   pause a running mission
  resume <mission>                           resume a paused mission
  cancel <mission> <reason>                  cancel a mission
  unblock <mission> <basis>                  clear a mission block
  propose-revision <mission> <proposal.json> open an approval request for a revision
  revise <mission> <revision.json>           apply an approved revision
  approve|reject|defer <mission> <request> <approval>
                                             record a decision on an approval request

environment: RAINBASE_HOST_TOKEN (required), RAINBASE_SOCKET (default ${DEFAULT_SOCKET})`;

export type CommandParse = { readonly ok: true; readonly request: unknown } | { readonly ok: false; readonly message: string };

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly write: (text: string) => void;
  readonly writeError: (text: string) => void;
  readonly readJson: (path: string) => CommandParse;
  readonly send: (socketPath: string, authToken: string, request: ControlRequest) => Promise<ControlResponse<unknown>>;
}

function Usage(message: string): CommandParse {
  return { ok: false, message: `${message}\n\n${USAGE}` };
}

function Request(action: string, payload?: unknown): CommandParse {
  return { ok: true, request: payload === undefined ? { action } : { action, payload } };
}

function FromFile(path: string | undefined, readJson: CliIo["readJson"], build: (content: unknown) => unknown): CommandParse {
  if (path === undefined) {
    return Usage("missing file argument");
  }
  const read = readJson(path);
  return read.ok ? { ok: true, request: build(read.request) } : read;
}

function Decision(command: string): "approved" | "rejected" | "deferred" | null {
  return command === "approve" ? "approved" : command === "reject" ? "rejected" : command === "defer" ? "deferred" : null;
}

export function ParseCommand(args: readonly string[], readJson: CliIo["readJson"]): CommandParse {
  const [command, mission, ...rest] = args;
  const text = rest.join(" ").trim();
  switch (command) {
    case "missions":
      return Request("mission.list");
    case "inspect":
    case "status":
    case "tasks":
    case "approvals":
    case "report":
    case "start":
    case "resume": {
      if (mission === undefined) return Usage(`${command} needs a mission id`);
      const action = {
        inspect: "mission.inspect",
        status: "session.status",
        tasks: "task.list",
        approvals: "approval.list",
        report: "report.export",
        start: "mission.start",
        resume: "mission.resume",
      }[command];
      return Request(action, { missionId: mission });
    }
    case "events": {
      if (mission === undefined) return Usage("events needs a mission id");
      const limit = rest[0] === undefined ? undefined : Number(rest[0]);
      return Request("events.list", limit === undefined ? { missionId: mission } : { missionId: mission, limit });
    }
    case "pause":
    case "cancel":
      if (mission === undefined || text.length === 0) return Usage(`${command} needs a mission id and a reason`);
      return Request(command === "pause" ? "mission.pause" : "mission.cancel", { missionId: mission, reason: text });
    case "unblock":
      if (mission === undefined || text.length === 0) return Usage("unblock needs a mission id and a basis");
      return Request("mission.unblock", { missionId: mission, resolutionBasis: text });
    case "create":
      return FromFile(mission, readJson, (definition) => ({ action: "mission.create", payload: definition }));
    case "propose-revision":
      if (mission === undefined) return Usage("propose-revision needs a mission id");
      return FromFile(rest[0], readJson, (proposal) => ({ action: "mission.propose_revision", payload: { missionId: mission, proposal } }));
    case "revise":
      if (mission === undefined) return Usage("revise needs a mission id");
      return FromFile(rest[0], readJson, (revision) => ({ action: "mission.revise", payload: { missionId: mission, revision } }));
    case "approve":
    case "reject":
    case "defer": {
      const [requestId, approvalId] = rest;
      if (mission === undefined || requestId === undefined || approvalId === undefined) {
        return Usage(`${command} needs a mission id, a request id and an approval id`);
      }
      return Request("approval.decide", { missionId: mission, requestId, approvalId, decision: Decision(command), expiresAtUtc: null });
    }
    case undefined:
      return Usage("no command given");
    default:
      return Usage(`unknown command ${command}`);
  }
}

export async function RunCli(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = ParseCommand(args, io.readJson);
  if (!parsed.ok) {
    io.writeError(`${parsed.message}\n`);
    return EXIT_USAGE;
  }
  const checked = ControlRequestSchema.safeParse(parsed.request);
  if (!checked.success) {
    const issues = checked.error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => `  ${issue.path.join(".")}: ${issue.message}`);
    io.writeError(`invalid request\n${issues.join("\n")}\n`);
    return EXIT_USAGE;
  }
  const authToken = io.env["RAINBASE_HOST_TOKEN"] ?? "";
  if (authToken.length === 0) {
    io.writeError("RAINBASE_HOST_TOKEN is not set\n");
    return EXIT_USAGE;
  }
  const response = await io.send(io.env["RAINBASE_SOCKET"] ?? DEFAULT_SOCKET, authToken, checked.data);
  if (!response.ok) {
    io.writeError(`${response.error.code}: ${response.error.message}\n`);
    return EXIT_REFUSED;
  }
  io.write(`${JSON.stringify(response.data, null, JSON_INDENT)}\n`);
  return EXIT_OK;
}

export function ReadJsonFile(path: string): CommandParse {
  try {
    if (statSync(path).size > MAX_JSON_FILE_BYTES) {
      return { ok: false, message: `${path} is larger than ${String(MAX_JSON_FILE_BYTES)} bytes` };
    }
    const content: unknown = JSON.parse(readFileSync(path, "utf8"));
    return { ok: true, request: content };
  } catch (error: unknown) {
    return { ok: false, message: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function Main(): Promise<void> {
  try {
    process.exitCode = await RunCli(process.argv.slice(2), {
      env: process.env,
      write: (text) => process.stdout.write(text),
      writeError: (text) => process.stderr.write(text),
      readJson: ReadJsonFile,
      send: (socketPath, authToken, request) => new ControlClient({ socketPath, authToken }).Send<unknown>(request),
    });
  } catch (error: unknown) {
    process.stderr.write(`cannot reach the host: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_REFUSED;
  }
}

if (import.meta.main) {
  void Main();
}
