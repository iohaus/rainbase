import { join } from "node:path";
import type { OmegaBridgedTool } from "../../src/runtime/omega/index.ts";
import { CallWriteTool, CHILD_STALL_MARGIN_MS, CHILD_TASK_TIMEOUT_MS, OpenRunner, ScriptedModel, WORKER_ROLE } from "../support/omega-fixtures.ts";
import { CommitOutput, Must, OpenStores, PublishOutput, RECOVERY_MISSION_ID, SeedMission, StartAttempt, T1, T2 } from "../support/recovery-fixtures.ts";

const [scenario, dataDir] = process.argv.slice(2);

function Die(): never {
  process.kill(process.pid, "SIGKILL");
  throw new Error("process survived SIGKILL");
}

async function Main(): Promise<void> {
  if (scenario === undefined || dataDir === undefined) {
    throw new Error("usage: omega-driver <scenario> <data-dir>");
  }
  const stores = OpenStores(dataDir, "proc-killed");
  const { coordinator } = stores;
  SeedMission(coordinator);
  const a1 = StartAttempt(coordinator, T1, "a1", "w1");
  CommitOutput(coordinator, T1, a1, PublishOutput(coordinator, a1, "x-t1"));
  const a2 = StartAttempt(coordinator, T2, "a2", "w2");

  const commitTool: OmegaBridgedTool = {
    name: "commit_result",
    description: "Commit the task result in Rainbase",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutatesExternalState: false,
    Execute() {
      CommitOutput(coordinator, T2, a2, PublishOutput(coordinator, a2, "x-t2"));
      return Die();
    },
  };
  const model = ScriptedModel((context) => {
    switch (scenario) {
      case "running_before_tool":
        return Die();
      case "after_tool_before_output":
        return context.toolResultCount === 0 ? Promise.resolve(CallWriteTool()) : Die();
      case "after_commit_before_run_completes":
        return Promise.resolve({ text: "", toolCalls: [{ id: "call-commit-1", name: "commit_result", arguments: {} }] });
      default:
        throw new Error(`model called in scenario ${scenario}`);
    }
  });
  const runner = await OpenRunner(dataDir, coordinator, model, join(dataDir, "external-writes.log"), {
    workerId: "child-worker",
    designatedRecoveryWorker: false,
    taskTimeoutMs: CHILD_TASK_TIMEOUT_MS,
    stallMarginMs: CHILD_STALL_MARGIN_MS,
    extraTools: [commitTool],
  });
  Must(await runner.SubmitAttemptRun({ missionId: RECOVERY_MISSION_ID, taskId: T2, attemptId: a2, roleId: WORKER_ROLE, prompt: "Do the scripted work" }));
  if (scenario === "queued_before_claim") {
    Die();
  }
  await runner.RunNextQueued();
  throw new Error(`scenario ${scenario} finished without being killed`);
}

Main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
