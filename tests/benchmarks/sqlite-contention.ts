import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  AsArtifactId,
  AsAttemptId,
  AsMissionRevisionId,
  AsTaskId,
  AsWorkerId,
  ComputeTaskKey,
  SHA256Hex,
  type InitializeMissionInput,
  type RainbaseError,
  type Result,
  type TaskDefinition,
} from "../../src/state/index.ts";
import { MakePolicy } from "../support/change-fixtures.ts";
import { CHILD_STALL_MARGIN_MS, CHILD_TASK_TIMEOUT_MS, OpenRunner, ScriptedModel, WORKER_ROLE } from "../support/omega-fixtures.ts";
import { COORDINATOR_ACTOR, Must, OPERATOR, OpenStores, RECOVERY_MISSION_ID, RecoveryMissionInput } from "../support/recovery-fixtures.ts";

function PositiveIntegerSetting(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? String(fallback));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const TASKS = PositiveIntegerSetting("BENCH_TASKS", 400);
const OMEGA_RUNS = PositiveIntegerSetting("BENCH_OMEGA_RUNS", 200);
const OMEGA_WORKERS = PositiveIntegerSetting("BENCH_OMEGA_WORKERS", 4);
const LEDGER_WORKERS = 8;
const P95 = 0.95;
const P50 = 0.5;
const BUCKET_SIZE = 50;

const LatencySummarySchema = z.strictObject({ count: z.number(), p50Ms: z.number(), p95Ms: z.number(), maxMs: z.number() });
const WorkerReportSchema = z.strictObject({
  workerId: z.string(),
  dispatch: LatencySummarySchema,
  errors: z.number().int(),
  busyErrors: z.number().int(),
  completed: z.array(z.string()),
});
type WorkerReport = z.infer<typeof WorkerReportSchema>;

interface LatencySummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

function Summarize(samples: readonly number[]): LatencySummary {
  const sorted = [...samples].sort((left, right) => left - right);
  const at = (quantile: number): number => sorted[Math.min(sorted.length - 1, Math.floor(quantile * sorted.length))] ?? 0;
  return { count: sorted.length, p50Ms: Round(at(P50)), p95Ms: Round(at(P95)), maxMs: Round(sorted.at(-1) ?? 0) };
}

function Round(value: number): number {
  return Math.round(value * 100) / 100;
}

function IsBusy(error: RainbaseError): boolean {
  return /SQLITE_BUSY|database is locked/i.test(`${error.message} ${JSON.stringify(error.details ?? {})}`);
}

function Timed<T>(samples: number[], busy: { count: number }, run: () => Result<T>): T {
  const started = performance.now();
  const result = run();
  samples.push(performance.now() - started);
  if (!result.ok) {
    if (IsBusy(result.error)) busy.count += 1;
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function BenchMissionInput(): InitializeMissionInput {
  const base = RecoveryMissionInput();
  const tasks: TaskDefinition[] = [];
  for (let index = 0; index < TASKS; index += 1) {
    const taskId = AsTaskId(`bench-${String(index).padStart(4, "0")}`);
    const taskKey = Must(ComputeTaskKey({ missionId: RECOVERY_MISSION_ID, kind: "bench", snapshotId: base.initialSnapshot.snapshotId, inputs: [], specRevision: null, contractVersion: taskId }));
    tasks.push({
      taskId,
      taskKey,
      createdInRevision: AsMissionRevisionId("rev-1"),
      kind: "bench",
      snapshotId: base.initialSnapshot.snapshotId,
      inputs: [],
      specRevision: null,
      dependencies: [],
      role: "bench",
      acceptanceRule: "bench",
      contractVersion: taskId,
      budget: { maxDurationMs: 300_000, maxTokens: 10, maxRetries: 1, maxArtifacts: 2, maxDelegations: 0 },
      writeScope: [],
    });
  }
  const policy = { ...MakePolicy(null), artifactLimit: TASKS * 2, workerLimit: LEDGER_WORKERS };
  return {
    ...base,
    policy,
    initialRevision: { ...base.initialRevision, requiredTaskIds: tasks.map((task) => task.taskId), policyId: policy.policyId },
    initialTasks: tasks,
    initialWorkers: Array.from({ length: LEDGER_WORKERS }, (_value, index) => ({ workerId: AsWorkerId(`w${String(index)}`), status: "available" as const, activeAttemptId: null })),
  };
}

function LedgerBenchmark(dataDir: string): Record<string, unknown> {
  const stores = OpenStores(dataDir, "proc-bench");
  const { coordinator } = stores;
  const samples: number[] = [];
  const busy = { count: 0 };
  const byBucket: number[][] = [];
  try {
    Timed(samples, busy, () => coordinator.CreateMission(BenchMissionInput(), OPERATOR));
    Timed(samples, busy, () => coordinator.LaunchMission(RECOVERY_MISSION_ID, OPERATOR));
    for (let index = 0; index < TASKS; index += 1) {
      const bucket = Math.floor(index / BUCKET_SIZE);
      byBucket[bucket] ??= [];
      const local: number[] = [];
      const taskId = AsTaskId(`bench-${String(index).padStart(4, "0")}`);
      const attemptId = AsAttemptId(`a-${String(index)}`);
      const artifactId = AsArtifactId(`x-${String(index)}`);
      Timed(local, busy, () => coordinator.MarkTaskReady(RECOVERY_MISSION_ID, taskId, COORDINATOR_ACTOR));
      Timed(local, busy, () =>
        coordinator.BeginTaskAttempt(
          RECOVERY_MISSION_ID,
          { taskId, workerId: AsWorkerId(`w${String(index % LEDGER_WORKERS)}`), attemptId, leaseDurationMs: 600_000, inputDigest: SHA256Hex(taskId) },
          COORDINATOR_ACTOR,
        ),
      );
      Timed(local, busy, () => coordinator.PublishAndFinalizeArtifact(RECOVERY_MISSION_ID, artifactId, attemptId, Buffer.from(`{"task":"${taskId}"}`), "application/json", COORDINATOR_ACTOR));
      Timed(local, busy, () => coordinator.VerifyAttemptOutput(RECOVERY_MISSION_ID, taskId, attemptId, artifactId, true, COORDINATOR_ACTOR));
      Timed(local, busy, () => coordinator.CommitTaskOutcome(RECOVERY_MISSION_ID, taskId, attemptId, artifactId, COORDINATOR_ACTOR));
      samples.push(...local);
      byBucket[bucket].push(...local);
    }
    const mission = Must(coordinator.InspectMission(RECOVERY_MISSION_ID));
    const committed = Object.values(mission.tasks).filter((task) => task.status === "committed").length;
    const duplicateCommits = Object.values(mission.tasks).filter(
      (task) => Object.values(mission.attempts).filter((attempt) => attempt.taskId === task.taskId && attempt.status === "committed").length > 1,
    ).length;
    return {
      transactions: Summarize(samples),
      busyErrors: busy.count,
      busyErrorRate: busy.count / Math.max(1, samples.length),
      latencyByMissionSize: byBucket.map((bucketSamples, bucket) => ({ tasksAlreadyCommitted: bucket * BUCKET_SIZE, ...Summarize(bucketSamples) })),
      finalEventCount: mission.events.length,
      committedTasks: committed,
      duplicateCommits,
    };
  } finally {
    stores.Close();
  }
}

function RunOmegaWorker(dataDir: string, workerId: string): Promise<WorkerReport> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [import.meta.filename, "omega-worker", dataDir, workerId], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, NODE_COMPILE_CACHE: join(import.meta.dirname, "..", "..", "node_modules", ".cache", "node-compile") },
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      if (code !== 0) {
        rejectRun(new Error(`omega worker ${workerId} exited with ${String(code)}`));
        return;
      }
      const parsed = WorkerReportSchema.safeParse(JSON.parse(stdout));
      if (parsed.success) {
        resolveRun(parsed.data);
      } else {
        rejectRun(new Error(`omega worker ${workerId} produced an unexpected report`));
      }
    });
  });
}

async function OmegaWorkerProcess(dataDir: string, workerId: string): Promise<void> {
  const stores = OpenStores(dataDir, `proc-${workerId}`);
  const runner = await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("ok")), join(dataDir, "writes.log"), {
    workerId,
    designatedRecoveryWorker: false,
    taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
    stallMarginMs: CHILD_STALL_MARGIN_MS,
  });
  const samples: number[] = [];
  const completed: string[] = [];
  let errors = 0;
  let busyErrors = 0;
  let idle = 0;
  while (idle < 2) {
    const started = performance.now();
    const result = await runner.RunNextQueued();
    samples.push(performance.now() - started);
    if (!result.ok) {
      errors += 1;
      if (IsBusy(result.error)) busyErrors += 1;
      continue;
    }
    if (result.value === null) {
      idle += 1;
      continue;
    }
    completed.push(result.value.omegaRunId);
  }
  runner.Close();
  stores.Close();
  process.stdout.write(JSON.stringify({ workerId, dispatch: Summarize(samples), errors, busyErrors, completed }));
}

async function OmegaBenchmark(dataDir: string): Promise<Record<string, unknown>> {
  const stores = OpenStores(dataDir, "proc-omega-submit");
  const runner = await OpenRunner(dataDir, stores.coordinator, ScriptedModel(() => Promise.resolve("ok")), join(dataDir, "writes.log"), {
    workerId: "submitter",
    designatedRecoveryWorker: false,
    taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
    stallMarginMs: CHILD_STALL_MARGIN_MS,
  });
  for (let index = 0; index < OMEGA_RUNS; index += 1) {
    Must(await runner.SubmitAttemptRun({ missionId: RECOVERY_MISSION_ID, taskId: AsTaskId("bench-0000"), attemptId: AsAttemptId(`omega-${String(index)}`), roleId: WORKER_ROLE, prompt: "bench" }));
  }
  runner.Close();
  stores.Close();
  const workers = await Promise.all(Array.from({ length: OMEGA_WORKERS }, (_value, index) => RunOmegaWorker(dataDir, `bench-worker-${String(index)}`)));
  const completed = workers.flatMap((worker) => worker.completed);
  return {
    workers: workers.map((worker) => ({ workerId: worker.workerId, dispatch: worker.dispatch, errors: worker.errors, busyErrors: worker.busyErrors })),
    runsSubmitted: OMEGA_RUNS,
    runsCompleted: completed.length,
    runsCompletedTwice: completed.length - new Set(completed).size,
  };
}

async function Main(): Promise<void> {
  const [mode, dataDirArg, workerId] = process.argv.slice(2);
  if (mode === "omega-worker" && dataDirArg !== undefined && workerId !== undefined) {
    await OmegaWorkerProcess(dataDirArg, workerId);
    return;
  }
  const dataDir = mkdtempSync(join(tmpdir(), "rainbase-bench-"));
  try {
    const ledger = LedgerBenchmark(dataDir);
    const omega = await OmegaBenchmark(dataDir);
    process.stdout.write(
      `${JSON.stringify({ measuredAtUtc: new Date().toISOString(), node: process.version, parameters: { TASKS, OMEGA_RUNS, OMEGA_WORKERS }, ledger, omega }, null, 2)}\n`,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

Main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
