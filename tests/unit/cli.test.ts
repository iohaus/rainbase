import { describe, expect, it } from "vitest";
import { ParseCommand, RunCli, type CliIo } from "../../src/client/cli.ts";
import type { ControlRequest, ControlResponse } from "../../src/host/control-protocol.ts";
import { MakeError } from "../../src/state/index.ts";

const NO_FILES: CliIo["readJson"] = (path) => ({ ok: false, message: `no file ${path}` });

function Requested(args: readonly string[]): unknown {
  const parsed = ParseCommand(args, (path) => ({ ok: true, request: { from: path } }));
  return parsed.ok ? parsed.request : parsed.message;
}

function Io(response: ControlResponse<unknown> | null, env: Readonly<Record<string, string>> = { RAINBASE_HOST_TOKEN: "t" }) {
  const out: string[] = [];
  const err: string[] = [];
  const sent: ControlRequest[] = [];
  const io: CliIo = {
    env,
    write: (text) => {
      out.push(text);
    },
    writeError: (text) => {
      err.push(text);
    },
    readJson: NO_FILES,
    send: (_socket, _token, request) => {
      sent.push(request);
      if (response === null) throw new Error("send must not be called");
      return Promise.resolve(response);
    },
  };
  return { io, out, err, sent };
}

const STAMP = { wallClockUtc: "2026-12-19T10:00:00.000Z", monotonicMs: 1, incarnationId: "proc-1" };

describe("Command line client", () => {
  it("maps each command onto exactly one control request", () => {
    expect(Requested(["missions"])).toEqual({ action: "mission.list" });
    expect(Requested(["status", "m-1"])).toEqual({ action: "session.status", payload: { missionId: "m-1" } });
    expect(Requested(["events", "m-1", "20"])).toEqual({ action: "events.list", payload: { missionId: "m-1", limit: 20 } });
    expect(Requested(["pause", "m-1", "waiting", "for", "review"])).toEqual({ action: "mission.pause", payload: { missionId: "m-1", reason: "waiting for review" } });
    expect(Requested(["unblock", "m-1", "remote", "fixed"])).toEqual({ action: "mission.unblock", payload: { missionId: "m-1", resolutionBasis: "remote fixed" } });
    expect(Requested(["create", "mission.json"])).toEqual({ action: "mission.create", payload: { from: "mission.json" } });
    expect(Requested(["propose-revision", "m-1", "p.json"])).toEqual({ action: "mission.propose_revision", payload: { missionId: "m-1", proposal: { from: "p.json" } } });
    expect(Requested(["revise", "m-1", "r.json"])).toEqual({ action: "mission.revise", payload: { missionId: "m-1", revision: { from: "r.json" } } });
    expect(Requested(["defer", "m-1", "req-1", "app-1"])).toEqual({
      action: "approval.decide",
      payload: { missionId: "m-1", requestId: "req-1", approvalId: "app-1", decision: "deferred", expiresAtUtc: null },
    });
  });

  it("explains missing arguments and unknown commands instead of guessing", () => {
    expect(String(Requested([]))).toContain("no command given");
    expect(String(Requested(["launch", "m-1"]))).toContain("unknown command launch");
    expect(String(Requested(["pause", "m-1"]))).toContain("needs a mission id and a reason");
    expect(String(Requested(["approve", "m-1", "req-1"]))).toContain("needs a mission id, a request id and an approval id");
    expect(String(Requested(["revise", "m-1"]))).toContain("missing file argument");
  });

  it("never sends a request that fails protocol validation or lacks a token", async () => {
    const invalid = Io(null);
    expect(await RunCli(["start", "../m-1"], invalid.io)).toBe(2);
    expect(invalid.err.join("")).toContain("payload.missionId");
    const tokenless = Io(null, {});
    expect(await RunCli(["missions"], tokenless.io)).toBe(2);
    expect(tokenless.err.join("")).toContain("RAINBASE_HOST_TOKEN");
    expect([...invalid.sent, ...tokenless.sent]).toEqual([]);
  });

  it("prints the host's data on success and its error code on refusal", async () => {
    const accepted = Io({ ok: true, source: "ledger", ...STAMP, data: { missionStatus: "running" } });
    expect(await RunCli(["status", "m-1"], accepted.io)).toBe(0);
    expect(JSON.parse(accepted.out.join(""))).toEqual({ missionStatus: "running" });
    const refused = Io({ ok: false, ...STAMP, error: MakeError("domain_outcome", "NO_REPORT_ARTIFACT", "Mission does not have a committed report artifact") });
    expect(await RunCli(["report", "m-1"], refused.io)).toBe(1);
    expect(refused.err.join("")).toBe("NO_REPORT_ARTIFACT: Mission does not have a committed report artifact\n");
  });
});
