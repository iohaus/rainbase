import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AsOperationId, AsProcessIncarnationId, Canonicalize, ComputeOperationKey, CreateSystemMonotonicClock, SHA256Hex } from "../../src/state/index.ts";
import {
  COORDINATOR_ACTOR,
  CommitOutput,
  Must,
  OpenStores,
  PublishOutput,
  RECOVERY_MISSION_ID,
  SeedMission,
  StartAttempt,
  T1,
  T2,
} from "../support/recovery-fixtures.ts";

const [scenario, dataDir, externalUrl] = process.argv.slice(2);

function Die(): never {
  process.kill(process.pid, "SIGKILL");
  throw new Error("process survived SIGKILL");
}

async function Main(): Promise<void> {
  if (scenario === undefined || dataDir === undefined) {
    throw new Error("usage: driver <scenario> <data-dir> [external-url]");
  }
  if (scenario === "host_holding_lock") {
    const { RainbaseHost } = await import("../../src/host/rainbase-host.ts");
    await RainbaseHost.Start({ scheduling: "manual", operatorId: "operator-1", dataDir, authToken: "fault-token", clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-killed-host")) });
    writeFileSync(join(dataDir, "host-ready"), "ready\n");
    await new Promise(() => undefined);
    return;
  }
  const stores = OpenStores(dataDir, "proc-killed");
  const { coordinator, artifacts } = stores;
  SeedMission(coordinator);
  const a1 = StartAttempt(coordinator, T1, "a1", "w1");
  CommitOutput(coordinator, T1, a1, PublishOutput(coordinator, a1, "x-t1"));
  const a2 = StartAttempt(coordinator, T2, "a2", "w2");

  switch (scenario) {
    case "after_start":
      Die();
      break;
    case "after_publish_before_ledger":
      Must(artifacts.Publish(Buffer.from("{\"output\":\"orphan\"}"), "application/json", { maxArtifactBytes: 1_048_576, allowedMediaTypes: ["application/json"] }));
      Die();
      break;
    case "after_artifact_commit_before_task_commit": {
      const output = PublishOutput(coordinator, a2, "x-t2");
      Must(coordinator.VerifyAttemptOutput(RECOVERY_MISSION_ID, T2, a2, output, true, COORDINATOR_ACTOR));
      Die();
      break;
    }
    case "after_task_commit":
      CommitOutput(coordinator, T2, a2, PublishOutput(coordinator, a2, "x-t2"));
      Die();
      break;
    case "mid_external_call":
    case "after_external_write_before_receipt": {
      const key = SHA256Hex("remote write for t2");
      const args = { idempotencyKey: key };
      const taskKey = Must(coordinator.InspectMission(RECOVERY_MISSION_ID)).tasks[T2]?.taskKey;
      if (taskKey === undefined) throw new Error("missing task key");
      const operationKey = Must(ComputeOperationKey({ missionId: RECOVERY_MISSION_ID, taskId: T2, taskKey, operationKind: "remote_write@1", canonicalRequest: args }));
      Must(
        coordinator.BeginExternalOperation(
          RECOVERY_MISSION_ID,
          { operationId: AsOperationId("op-t2"), operationKey, taskId: T2, attemptId: a2, kind: "remote_write@1", externalSystem: "remote", requestDigest: SHA256Hex(Must(Canonicalize(args))), idempotencyKey: operationKey, appliesOnce: true, requestArgs: args },
          COORDINATOR_ACTOR,
        ),
      );
      const request = fetch(`${externalUrl ?? ""}/write`, { method: "POST", headers: { "idempotency-key": key } });
      if (scenario === "mid_external_call") {
        setTimeout(Die, 5);
        await request;
        await new Promise(() => undefined);
      }
      await request;
      Die();
      break;
    }
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
}

Main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
