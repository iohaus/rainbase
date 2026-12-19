#!/usr/bin/env node
import process from "node:process";
import { RainbaseHost } from "./rainbase-host.ts";

const DEFAULT_DATA_DIR = "./data";
const DEFAULT_RUNS_DIR = "./runs";

async function Main(): Promise<void> {
  const dataDir = process.env["RAINBASE_DATA_DIR"] ?? DEFAULT_DATA_DIR;
  const runsDir = process.env["RAINBASE_RUNS_DIR"] ?? DEFAULT_RUNS_DIR;
  const authToken = process.env["RAINBASE_HOST_TOKEN"] ?? "";
  const operatorId = process.env["RAINBASE_OPERATOR_ID"] ?? "";

  const started = await RainbaseHost.Start({
    dataDir,
    runsDir,
    runId: `host-${String(Date.now())}`,
    authToken,
    operatorId,
  });

  if (!started.ok) {
    process.stderr.write(`${started.error.code}: ${started.error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const host = started.value;
  process.stdout.write(`Rainbase host listening on ${host.socketPath}\n`);

  const shutdown = (): void => {
    void host.Close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  void Main();
}
