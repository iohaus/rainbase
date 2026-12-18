import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IsolatedTestCheck, SonarQubeGateCheck, type CandidateCheckContext } from "../../src/changes/index.ts";
import { AsAttemptId, AsMissionId, AsOperationId, AsTaskId, Ok, SHA256Hex, type CanonicalValue } from "../../src/state/index.ts";
import type { FetchLike } from "../../src/tools/github/index.ts";
import { SonarQubeClient } from "../../src/tools/sonarqube/index.ts";
import { TirionWorker, type TirionWorkerConfig } from "../../src/tools/tirion/index.ts";
import { IsolatedCommandRunner } from "../../src/tools/verification/index.ts";
import { MakeChangeRecord } from "../support/change-records.ts";

const CANDIDATE = "c".repeat(40);
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  delete process.env["FAKE_RUN_EXIT"];
});

function TempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function Script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function FakeRuntime(dir: string): string {
  return Script(
    dir,
    "fake-runtime",
    [
      'case "$1" in',
      '  image) echo "sha256:fake-image"; exit 0 ;;',
      "  rm) exit 0 ;;",
      '  run) echo "runtime-args: $*"; exit "${FAKE_RUN_EXIT:-0}" ;;',
      "esac",
      "exit 2",
    ].join("\n"),
  );
}

function Context(worktreeDir: string, pullRequestNumber: number | null = null): CandidateCheckContext {
  return { change: MakeChangeRecord("validating", CANDIDATE), candidateCommit: CANDIDATE, worktreeDir, pullRequestNumber };
}

function TestCheck(runtimeBin: string): IsolatedTestCheck {
  return new IsolatedTestCheck(new IsolatedCommandRunner(runtimeBin), {
    imageRef: "example/test-image:1",
    command: ["npm", "test"],
    cpuLimit: 1,
    memoryMb: 256,
    pidsLimit: 64,
    timeoutMs: 10_000,
  });
}

describe("Isolated test check", () => {
  it("maps test exit codes to pass or fail and runtime failures to unknown, never fail", async () => {
    const dir = TempDir("rainbase-checks-");
    const check = TestCheck(FakeRuntime(dir));
    const expectations: readonly [string, string][] = [
      ["0", "pass"],
      ["1", "fail"],
      ["125", "unknown"],
      ["127", "unknown"],
    ];
    for (const [exit, outcome] of expectations) {
      process.env["FAKE_RUN_EXIT"] = exit;
      const report = await check.Run(Context(dir));
      expect(report.outcome, `exit ${exit}`).toBe(outcome);
      const evidence = JSON.parse(Buffer.from(report.evidence).toString("utf8")) as { readonly candidateCommit: string; readonly stdout: string };
      expect(evidence.candidateCommit).toBe(CANDIDATE);
      expect(evidence.stdout).toContain("--network none");
    }
    const missing = await TestCheck(join(dir, "no-such-runtime")).Run(Context(dir));
    expect(missing.outcome).toBe("unknown");
    expect(missing.summary).toContain("could not complete");
  });
});

describe("SonarQube gate check", () => {
  function Client(gateStatus: string, revision: string): SonarQubeClient {
    const fetchFn: FetchLike = (input) => {
      const url = String(input);
      const json = (body: unknown): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      if (url.includes("/api/settings/values")) return json({ settings: [{ key: "sonar.autoscan.enabled", value: "false" }] });
      if (url.includes("/api/ce/task")) return json({ task: { id: "CE-1", status: "SUCCESS", analysisId: "AN-1", componentKey: "example_target", pullRequest: "7" } });
      if (url.includes("/api/qualitygates/project_status")) return json({ projectStatus: { status: gateStatus, conditions: [] } });
      if (url.includes("/api/project_analyses/search")) return json({ analyses: [{ key: "AN-1", date: "2026-12-18T12:00:00+0000", revision }] });
      return Promise.resolve(new Response("not found", { status: 404 }));
    };
    return new SonarQubeClient({ baseUrl: "https://sonar.test", organization: "example", fetchFn });
  }

  function GateCheck(client: SonarQubeClient, seen: string[]): SonarQubeGateCheck {
    return new SonarQubeGateCheck({
      client,
      projectKey: "example_target",
      needsPullRequest: true,
      pollIntervalMs: 1,
      sleepFn: () => Promise.resolve(),
      runScanner: (input) => {
        seen.push(`${input.candidateSha}:${input.pullRequestKey ?? "none"}`);
        return Promise.resolve(Ok({ scannerVersion: "test", reportTaskContent: "projectKey=example_target\nceTaskId=CE-1\n", stdout: "", stderr: "" }));
      },
    });
  }

  it("binds the scan to the candidate and its draft pull request and reports the gate for that exact commit", async () => {
    const seen: string[] = [];
    const pass = await GateCheck(Client("OK", CANDIDATE), seen).Run(Context("/tmp/worktree", 7));
    expect(pass.outcome).toBe("pass");
    expect(seen).toEqual([`${CANDIDATE}:7`]);
    expect(JSON.parse(Buffer.from(pass.evidence).toString("utf8"))).toMatchObject({ analysisId: "AN-1", observedSha: CANDIDATE });
    expect((await GateCheck(Client("ERROR", CANDIDATE), seen).Run(Context("/tmp/worktree", 7))).outcome).toBe("fail");
    expect((await GateCheck(Client("OK", "e".repeat(40)), seen).Run(Context("/tmp/worktree", 7))).outcome).toBe("unknown");
  });

  it("does not scan without the draft pull request it needs", async () => {
    const seen: string[] = [];
    const report = await GateCheck(Client("OK", CANDIDATE), seen).Run(Context("/tmp/worktree", null));
    expect(report.outcome).toBe("unknown");
    expect(seen).toEqual([]);
  });
});

describe("Tirion worker orchestration", () => {
  function Worker(dir: string, overrides: Partial<TirionWorkerConfig> = {}): TirionWorker {
    return new TirionWorker({
      runtimeBin: FakeRuntime(dir),
      imageRef: "example/tirion-image:1",
      tirionBinaryPath: Script(dir, "tirion", 'if [ "$1" = "--version" ]; then echo "tirion 9.9.9"; fi'),
      settingsFile: Script(dir, "settings.toml", ""),
      scratchParentDir: join(dir, "scratch"),
      provider: null,
      cpuLimit: 1,
      memoryMb: 256,
      pidsLimit: 64,
      maxModelRequests: 4,
      maxOutputBytes: 65_536,
      timeoutMs: 10_000,
      ...overrides,
    });
  }

  const TASK: CanonicalValue = {
    changeId: "m-1:change:1",
    baseCommit: "a".repeat(40),
    inputDigest: SHA256Hex("tree"),
    permittedPaths: ["src/lib"],
    intendedEffect: "Remove the unused variable",
    acceptanceCriteria: "Tests pass",
    findingSummary: "Unused variable",
  };

  function Execute(worker: TirionWorker, args: CanonicalValue, workspaceRoot: string) {
    return worker.AsToolRegistration().Execute(args, {
      missionId: AsMissionId("m-1"),
      taskId: AsTaskId("t-1"),
      attemptId: AsAttemptId("a-1"),
      operationId: AsOperationId("op-1"),
      idempotencyKey: "k",
      workspaceRoot,
      resolvedPaths: [],
      validatedUrls: [],
    });
  }

  it("records a receipt for a clean exit and reports other exits as retry-safe failures", async () => {
    const dir = TempDir("rainbase-tirion-orchestration-");
    const workspace = TempDir("rainbase-tirion-workspace-");
    const worker = Worker(dir);
    const ok = await Execute(worker, TASK, workspace);
    expect(ok.status).toBe("succeeded");
    if (ok.status === "succeeded") {
      expect(ok.output.receipt).toMatchObject({ tirionVersion: "tirion 9.9.9", imageDigest: "sha256:fake-image", exitCode: 0, timedOut: false });
      expect(ok.output.stdout).toContain("--network none");
      expect(ok.output.stdout).toContain("fail-on-ask");
      expect(ok.receiptDigest).toBe(ok.output.receiptDigest);
    }
    process.env["FAKE_RUN_EXIT"] = "3";
    expect(await Execute(worker, TASK, workspace)).toMatchObject({ status: "failed", retrySafe: true });
    expect(await Execute(worker, { ...(TASK as Record<string, CanonicalValue>), baseCommit: "main" }, workspace)).toMatchObject({ status: "failed", retrySafe: true });
    expect(await Execute(Worker(dir, { tirionBinaryPath: join(dir, "missing") }), TASK, workspace)).toMatchObject({ status: "failed", retrySafe: true });
  });
});

describe("Loopback forwarder", () => {
  it("relays loopback TCP to the gateway socket and refuses bad arguments", async () => {
    const dir = TempDir("rainbase-forwarder-");
    const socketPath = join(dir, "gw.sock");
    const server = createServer((request, response) => {
      response.end(`relayed ${request.url ?? ""}`);
    });
    await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
    cleanups.push(() => server.close());
    const port = 40_000 + (process.pid % 20_000);
    const readyFile = join(dir, "ready");
    const forwarder = spawn(process.execPath, ["src/tools/tirion/loopback-forwarder.ts", String(port), socketPath, readyFile], { stdio: "ignore" });
    cleanups.push(() => forwarder.kill("SIGKILL"));
    for (let attempt = 0; attempt < 100 && !existsSync(readyFile); attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    const body = await new Promise<string>((resolveBody, rejectBody) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/v1/models" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveBody(Buffer.concat(chunks).toString("utf8"));
        });
      });
      req.on("error", rejectBody);
      req.end();
    });
    expect(body).toBe("relayed /v1/models");

    const bad = spawn(process.execPath, ["src/tools/tirion/loopback-forwarder.ts", "0"], { stdio: "ignore" });
    const exitCode = await new Promise<number | null>((resolveExit) => bad.on("exit", resolveExit));
    expect(exitCode).toBe(64);
  });
});
