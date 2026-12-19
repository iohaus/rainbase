import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ControlClient } from "../../src/client/control-client.ts";
import { RainbaseHost } from "../../src/host/rainbase-host.ts";
import {
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsSnapshotId,
  AsTaskId,
  ComputeTaskKey,
  SHA256Hex,
  type InitializeMissionInput,
  type Mission,
  type MissionEvent,
  type RunPolicy,
  type SourceSnapshot,
  type TaskDefinition,
} from "../../src/state/index.ts";

function BuildMissionPayload(): InitializeMissionInput {
  const missionId = AsMissionId("m-host-1");
  const policy: RunPolicy = {
    policyId: AsPolicyId("pol-1"),
    missionDeadlineMs: 3600_000,
    taskTimeoutMs: 60_000,
    retryLimit: 2,
    workerLimit: 1,
    tokenBudget: 10_000,
    checkerCpuLimit: 1,
    checkerMemoryMb: 512,
    checkerTimeoutMs: 10_000,
    artifactLimit: 10,
    maxArtifactBytes: 65_536,
    allowedMediaTypes: ["application/json"],
    delegationLimit: 2,
    writeScope: [],
    networkScope: [],
    maxEvidenceGapSeconds: 900,
    allowDynamicPlanning: false,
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
  const key = ComputeTaskKey({
    missionId,
    kind: "triage",
    snapshotId: snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    contractVersion: "v1",
  });
  if (!key.ok) throw new Error(key.error.message);
  const t1: TaskDefinition = {
    taskId: AsTaskId("t1"),
    taskKey: key.value,
    createdInRevision: AsMissionRevisionId("rev-1"),
    kind: "triage",
    snapshotId: snapshot.snapshotId,
    inputs: [],
    specRevision: null,
    dependencies: [],
    role: "triage",
    acceptanceRule: "schema-v1",
    contractVersion: "v1",
    budget: { maxDurationMs: 30_000, maxTokens: 5000, maxRetries: 2, maxArtifacts: 5, maxDelegations: 1 },
    writeScope: [],
  };
  return {
    missionId,
    initialRevision: {
      revisionId: AsMissionRevisionId("rev-1"),
      missionId,
      parentRevisionId: null,
      objective: "Control boundary test mission",
      targetRule: "pinned-main",
      requiredTaskIds: [t1.taskId],
      requiredPropertyIds: [],
      policyId: policy.policyId,
      crewConfigDigest: SHA256Hex("crew-v1"),
      createdBy: { actorId: "joe", role: "human" },
      approvalId: null,
      priorEvidenceNote: null,
      createdAtUtc: "2026-12-18T10:00:00.000Z",
    },
    policy,
    initialSnapshot: snapshot,
    initialTasks: [t1],
    initialSpecifications: [],
    initialProperties: [],
    initialWorkers: [],
  };
}

describe("RainbaseHost and ControlClient boundary", () => {
  it("enforces single-host lock, authentication, audited transitions, and finished-mission guards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rainbase-host-"));
    const dataDir = join(dir, "data");
    const runsDir = join(dir, "runs");
    const authToken = "test-host-secret-token";
    let host: RainbaseHost | undefined;

    try {
      const started = await RainbaseHost.Start({ scheduling: "manual",
        dataDir,
        runsDir,
        runId: "host-test",
        authToken,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      host = started.value;

      const secondHost = await RainbaseHost.Start({ scheduling: "manual", dataDir, authToken });
      expect(secondHost.ok).toBe(false);
      if (!secondHost.ok) {
        expect(secondHost.error.code).toBe("HOST_LOCK_HELD");
      }

      const badClient = new ControlClient({
        socketPath: host.socketPath,
        authToken: "wrong-token",
        actorId: "joe",
      });
      const unauth = await badClient.Send({ action: "mission.list" });
      expect(unauth.ok).toBe(false);
      if (!unauth.ok) {
        expect(unauth.error.category).toBe("authorization_violation");
      }

      const client = new ControlClient({
        socketPath: host.socketPath,
        authToken,
        actorId: "joe",
      });

      const created = await client.Send({ action: "mission.create", payload: BuildMissionPayload() });
      expect(created.ok).toBe(true);
      if (created.ok) {
        expect(created.source).toBe("ledger");
        expect(created.wallClockUtc).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(created.monotonicMs).toBeGreaterThanOrEqual(0);
      }

      const missionId = AsMissionId("m-host-1");
      expect((await client.Send({ action: "mission.start", payload: { missionId } })).ok).toBe(true);
      expect((await client.Send({ action: "mission.pause", payload: { missionId, reason: "Operator inspection" } })).ok).toBe(true);

      const inspected = await client.Send<Mission>({ action: "mission.inspect", payload: { missionId } });
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(inspected.data.status).toBe("paused");
        expect(inspected.data.needsHumanDecision).toBe(false);
      }

      expect((await client.Send({ action: "mission.cancel", payload: { missionId, reason: "Done testing" } })).ok).toBe(true);
      expect((await client.Send({ action: "mission.resume", payload: { missionId } })).ok).toBe(false);

      const events = await client.Send<readonly MissionEvent[]>({ action: "events.list", payload: { missionId } });
      expect(events.ok).toBe(true);
      if (events.ok) {
        expect(events.data.map((e) => e.kind)).toEqual([
          "mission_created",
          "mission_launched",
          "mission_paused",
          "mission_cancelled",
        ]);
        expect(events.data.every((e) => e.actorId === "joe" && e.actorRole === "human")).toBe(true);
      }
    } finally {
      await host?.Close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
