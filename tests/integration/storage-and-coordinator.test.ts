import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { RunLogProjector } from "../../src/events/run-log-projector.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AsArtifactId,
  AsAttemptId,
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  ComputeTaskKey,
  CreateSystemMonotonicClock,
  SHA256Hex,
  type Actor,
  type InitializeMissionInput,
  type RunPolicy,
  type SourceSnapshot,
  type TaskDefinition,
} from "../../src/state/index.ts";

const HUMAN_ACTOR: Actor = { actorId: "joe", role: "human" };
const COORDINATOR_ACTOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };

function MakeMissionInput(missionIdStr: string): InitializeMissionInput {
  const missionId = AsMissionId(missionIdStr);
  const policy: RunPolicy = {
    policyId: AsPolicyId("pol-1"),
    missionDeadlineMs: 3600_000,
    taskTimeoutMs: 60_000,
    retryLimit: 2,
    workerLimit: 2,
    tokenBudget: 100_000,
    checkerCpuLimit: 2,
    checkerMemoryMb: 1024,
    checkerTimeoutMs: 30_000,
    artifactLimit: 50,
    maxArtifactBytes: 65_536,
    allowedMediaTypes: ["application/json", "text/markdown"],
    delegationLimit: 5,
    writeScope: ["src/"],
    networkScope: [],
    maxEvidenceGapSeconds: 900,
    allowDynamicPlanning: true,
    evidenceRuleSet: "strict",
    remediation: null,
  };
  const snapshot: SourceSnapshot = {
    snapshotId: AsSnapshotId("snap-1"),
    repository: "iohaus/rainbase",
    commit: "a".repeat(40),
    treeDigest: SHA256Hex("tree"),
    dependencyDigest: SHA256Hex("deps"),
    buildConfigDigest: SHA256Hex("cfg"),
    submoduleDigests: {},
    workingTreeDigest: null,
  };
  const makeTask = (id: string, deps: readonly string[]): TaskDefinition => {
    const key = ComputeTaskKey({
      missionId,
      kind: "triage",
      snapshotId: snapshot.snapshotId,
      inputs: [],
      specRevision: null,
      contractVersion: id,
    });
    if (!key.ok) throw new Error(key.error.message);
    return {
      taskId: AsTaskId(id),
      taskKey: key.value,
      createdInRevision: AsMissionRevisionId("rev-1"),
      kind: "triage",
      snapshotId: snapshot.snapshotId,
      inputs: [],
      specRevision: null,
      dependencies: deps.map(AsTaskId),
      role: "triage",
      acceptanceRule: "schema-v1",
      contractVersion: id,
      budget: { maxDurationMs: 30_000, maxTokens: 10_000, maxRetries: 2, maxArtifacts: 5, maxDelegations: 1 },
      writeScope: [],
    };
  };
  const t1 = makeTask("t1", []);
  const t2 = makeTask("t2", ["t1"]);
  return {
    missionId,
    initialRevision: {
      revisionId: AsMissionRevisionId("rev-1"),
      missionId,
      parentRevisionId: null,
      objective: "Triage SonarQube findings",
      targetRule: "pinned-main",
      requiredTaskIds: [t1.taskId, t2.taskId],
      requiredPropertyIds: [],
      policyId: policy.policyId,
      crewConfigDigest: SHA256Hex("crew-v1"),
      createdBy: HUMAN_ACTOR,
      approvalId: null,
      priorEvidenceNote: null,
      createdAtUtc: "2026-12-18T10:00:00.000Z",
    },
    policy,
    initialSnapshot: snapshot,
    initialTasks: [t1, t2],
    initialSpecifications: [],
    initialProperties: [],
    initialWorkers: [
      { workerId: AsWorkerId("w1"), status: "available", activeAttemptId: null },
      { workerId: AsWorkerId("w2"), status: "available", activeAttemptId: null },
    ],
  };
}

describe("Content-addressed ArtifactStore", () => {
  it("publishes, verifies digests, detects tampering, rejects symlinks, and reports unreferenced objects", () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-artifacts-"));
    try {
      const store = new ArtifactStore(dir);
      const policy = { maxArtifactBytes: 1024, allowedMediaTypes: ["application/json"] };
      const bytes = new TextEncoder().encode(JSON.stringify({ ok: true }));

      const pub = store.Publish(bytes, "application/json", policy);
      expect(pub.ok).toBe(true);
      if (!pub.ok) return;

      const readBack = store.Read(pub.value.digest);
      expect(readBack.ok).toBe(true);
      if (readBack.ok) {
        expect(Buffer.from(readBack.value).toString("utf8")).toBe(JSON.stringify({ ok: true }));
      }

      const orphans = store.FindOrphans(new Set());
      expect(orphans.ok && orphans.value.includes(pub.value.digest)).toBe(true);

      const noOrphans = store.FindOrphans(new Set([pub.value.digest]));
      expect(noOrphans.ok && noOrphans.value.length).toBe(0);

      expect(store.Publish(new Uint8Array(2048), "application/json", policy).ok).toBe(false);
      expect(store.Publish(bytes, "application/octet-stream", policy).ok).toBe(false);

      writeFileSync(pub.value.objectPath, "tampered");
      const tamperedRead = store.Read(pub.value.digest);
      expect(tamperedRead.ok).toBe(false);
      if (!tamperedRead.ok) {
        expect(tamperedRead.error.code).toBe("ARTIFACT_DIGEST_CORRUPT");
      }

      const symTarget = join(dir, "outside.txt");
      writeFileSync(symTarget, "secret");
      const seedPub = store.Publish(new TextEncoder().encode("seed-for-dir"), "application/json", policy);
      if (seedPub.ok) {
        const fakeDigest = `${seedPub.value.digest.slice(0, 2)}${"f".repeat(62)}`;
        symlinkSync(symTarget, join(dir, "objects", seedPub.value.digest.slice(0, 2), fakeDigest));
        expect(store.Read(fakeDigest as typeof seedPub.value.digest).ok).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SQLite MissionLedger, MissionCoordinator, scheduler, and run-log projection", () => {
  it("persists a multi-task DAG across restart using relational tables, WAL mode, and JSONL event projection", () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-coord-"));
    const dbPath = join(dir, "rainbase.sqlite");
    const artDir = join(dir, "artifacts");
    const runLogPath = join(dir, "runs", "run-1.jsonl");
    let ledger1: MissionLedger | undefined;
    let ledger2: MissionLedger | undefined;

    try {
      const opened1 = MissionLedger.Open(dbPath);
      expect(opened1.ok).toBe(true);
      if (!opened1.ok) return;
      ledger1 = opened1.value;

      const pragmas = ledger1.GetPragmas();
      expect(pragmas.journalMode).toBe("wal");
      expect(pragmas.synchronous).toBe(2);
      expect(pragmas.foreignKeys).toBe(1);

      const coord1 = new MissionCoordinator({
        ledger: ledger1,
        artifacts: new ArtifactStore(artDir),
        clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-1")),
        runLog: new RunLogProjector(runLogPath),
      });

      const missionId = AsMissionId("m-dag");
      expect(coord1.CreateMission(MakeMissionInput("m-dag"), HUMAN_ACTOR).ok).toBe(true);
      expect(coord1.LaunchMission(missionId, HUMAN_ACTOR).ok).toBe(true);
      expect(coord1.MarkTaskReady(missionId, AsTaskId("t1"), COORDINATOR_ACTOR).ok).toBe(true);

      const schedule1 = coord1.PlanSchedule(missionId);
      expect(schedule1.ok).toBe(true);
      if (schedule1.ok) {
        expect(schedule1.value).toEqual([{ taskId: AsTaskId("t1"), workerId: AsWorkerId("w1") }]);
      }

      expect(
        coord1.BeginTaskAttempt(
          missionId,
          {
            taskId: AsTaskId("t1"),
            workerId: AsWorkerId("w1"),
            attemptId: AsAttemptId("a1"),
            leaseDurationMs: 5000,
            inputDigest: SHA256Hex("t1-in"),
          },
          COORDINATOR_ACTOR,
        ).ok,
      ).toBe(true);

      const artBytes = new TextEncoder().encode(JSON.stringify({ issues: ["SQ-1"] }));
      expect(
        coord1.PublishAndFinalizeArtifact(
          missionId,
          AsArtifactId("x1"),
          AsAttemptId("a1"),
          artBytes,
          "application/json",
          COORDINATOR_ACTOR,
        ).ok,
      ).toBe(true);

      expect(
        coord1.VerifyAttemptOutput(missionId, AsTaskId("t1"), AsAttemptId("a1"), AsArtifactId("x1"), true, COORDINATOR_ACTOR).ok,
      ).toBe(true);

      expect(
        coord1.CommitTaskOutcome(missionId, AsTaskId("t1"), AsAttemptId("a1"), AsArtifactId("x1"), COORDINATOR_ACTOR).ok,
      ).toBe(true);

      ledger1.Close();
      ledger1 = undefined;

      const opened2 = MissionLedger.Open(dbPath);
      expect(opened2.ok).toBe(true);
      if (!opened2.ok) return;
      ledger2 = opened2.value;

      const coord2 = new MissionCoordinator({
        ledger: ledger2,
        artifacts: new ArtifactStore(artDir),
        clock: CreateSystemMonotonicClock(AsProcessIncarnationId("proc-2")),
        runLog: new RunLogProjector(runLogPath),
      });

      const reloaded = coord2.InspectMission(missionId);
      expect(reloaded.ok).toBe(true);
      if (!reloaded.ok) return;
      expect(reloaded.value.tasks[AsTaskId("t1")]?.status).toBe("committed");
      expect(reloaded.value.tasks[AsTaskId("t1")]?.committedArtifactId).toBe(AsArtifactId("x1"));

      expect(coord2.MarkTaskReady(missionId, AsTaskId("t2"), COORDINATOR_ACTOR).ok).toBe(true);
      const events = coord2.ListEvents(missionId);
      expect(events.ok && events.value.length).toBe(9);

      const jsonlLines = readFileSync(runLogPath, "utf8").trim().split("\n");
      expect(jsonlLines.length).toBe(9);
    } finally {
      ledger2?.Close();
      ledger1?.Close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
