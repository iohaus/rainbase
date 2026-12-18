import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/artifact-store.ts";
import { MissionCoordinator } from "../../src/coordinator/mission-coordinator.ts";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AddTraceLink,
  AddTraceNode,
  AsMissionId,
  AsMissionRevisionId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsSnapshotId,
  CreateTraceGraph,
  FindCoverageGaps,
  InvalidateLinksForSnapshotAdvance,
  InvalidateLinksForSpecRevision,
  SHA256Hex,
  type Actor,
  type Clock,
  type ClockReading,
  type RunPolicy,
} from "../../src/state/index.ts";

const HUMAN: Actor = { actorId: "operator-1", role: "human" };
const tempDirs: string[] = [];

function CreateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function CreateClock(): Clock {
  let monotonicMs = 0;
  const incarnation = AsProcessIncarnationId("proc-trace-test");
  return {
    clockSource: "test.monotonic",
    processIncarnation: incarnation,
    Read(): ClockReading {
      monotonicMs += 100;
      return {
        monotonicMs,
        wallClockUtc: new Date(1_700_000_000_000 + monotonicMs).toISOString(),
        clockSource: "test.monotonic",
        processIncarnation: incarnation,
      };
    },
  };
}

function CreatePolicy(): RunPolicy {
  return {
    policyId: AsPolicyId("pol-trace"),
    missionDeadlineMs: 3_600_000,
    taskTimeoutMs: 60_000,
    retryLimit: 2,
    workerLimit: 1,
    tokenBudget: 50_000,
    checkerCpuLimit: 1,
    checkerMemoryMb: 512,
    checkerTimeoutMs: 10_000,
    artifactLimit: 20,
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
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Typed source-to-model-to-test traceability graph", () => {
  it("persists full finding-to-verification trace, invalidates links on snapshot and spec advances, and surfaces coverage gaps", () => {
    const dataDir = CreateTempDir("rainbase-trace-");
    const ledgerRes = MissionLedger.Open(join(dataDir, "rainbase.sqlite"));
    expect(ledgerRes.ok).toBe(true);
    if (!ledgerRes.ok) return;
    const ledger = ledgerRes.value;

    try {
      const missionId = AsMissionId("mission-trace-1");
      const snap1 = AsSnapshotId("snap-1");
      const snap2 = AsSnapshotId("snap-2");
      const commit1 = "a".repeat(40);
      const coordinator = new MissionCoordinator({
        ledger,
        artifacts: new ArtifactStore(join(dataDir, "artifacts")),
        clock: CreateClock(),
      });

      const created = coordinator.CreateMission(
        {
          missionId,
          initialRevision: {
            revisionId: AsMissionRevisionId("rev-1"),
            missionId,
            parentRevisionId: null,
            objective: "Trace SonarQube finding to verification",
            targetRule: `pinned:${commit1}`,
            requiredTaskIds: [],
            requiredPropertyIds: [],
            policyId: CreatePolicy().policyId,
            crewConfigDigest: SHA256Hex("crew-v1"),
            createdBy: HUMAN,
            approvalId: null,
            priorEvidenceNote: null,
            createdAtUtc: "2026-12-18T12:00:00.000Z",
          },
          policy: CreatePolicy(),
          initialSnapshot: {
            snapshotId: snap1,
            repository: "iohaus/oden",
            commit: commit1,
            treeDigest: SHA256Hex("tree-1"),
            dependencyDigest: SHA256Hex("dep-1"),
            buildConfigDigest: SHA256Hex("build-1"),
            submoduleDigests: {},
            workingTreeDigest: null,
          },
          initialTasks: [],
          initialSpecifications: [],
          initialProperties: [],
          initialWorkers: [],
        },
        HUMAN,
      );
      expect(created.ok).toBe(true);

      let graph = CreateTraceGraph(missionId);
      const now = "2026-12-18T12:01:00.000Z";

      const nodes = [
        {
          nodeId: "src-bitcask",
          missionId,
          kind: "source_evidence" as const,
          label: "Bitcask.java",
          snapshotId: snap1,
          specRevisionId: null,
          sourceBinding: {
            snapshotId: snap1,
            filePath: "oden/src/main/java/io/maelstrom/oden/Bitcask.java",
            blobDigest: SHA256Hex("bitcask-bytes"),
            lineHint: 50,
          },
          implementationBinding: null,
          metadata: {},
          createdAtUtc: now,
        },
        {
          nodeId: "finding-s2119",
          missionId,
          kind: "finding" as const,
          label: "java:S2119 Reuse Random instance",
          snapshotId: snap1,
          specRevisionId: null,
          sourceBinding: null,
          implementationBinding: null,
          metadata: { issueKey: "AaKJRxTpPz3OZibHUuWS" },
          createdAtUtc: now,
        },
        {
          nodeId: "spec-v1",
          missionId,
          kind: "spec_revision" as const,
          label: "Bitcask Spec v1",
          snapshotId: snap1,
          specRevisionId: "spec-rev-1",
          sourceBinding: null,
          implementationBinding: null,
          metadata: {},
          createdAtUtc: now,
        },
        {
          nodeId: "impl-bitcask",
          missionId,
          kind: "implementation_symbol" as const,
          label: "Bitcask.generateKey",
          snapshotId: snap1,
          specRevisionId: null,
          sourceBinding: null,
          implementationBinding: {
            commitSha: commit1,
            filePath: "oden/src/main/java/io/maelstrom/oden/Bitcask.java",
            symbolName: "Bitcask#generateKey",
          },
          metadata: {},
          createdAtUtc: now,
        },
        {
          nodeId: "verify-sonar-1",
          missionId,
          kind: "verification_result" as const,
          label: "SonarQube Gate OK",
          snapshotId: snap1,
          specRevisionId: "spec-rev-1",
          sourceBinding: null,
          implementationBinding: null,
          metadata: { analysisId: "AN-1" },
          createdAtUtc: now,
        },
        {
          nodeId: "cand-1",
          missionId,
          kind: "change_candidate" as const,
          label: "Candidate fix for S2119",
          snapshotId: snap1,
          specRevisionId: null,
          sourceBinding: null,
          implementationBinding: null,
          metadata: {},
          createdAtUtc: now,
        },
      ];

      for (const node of nodes) {
        const added = AddTraceNode(graph, node);
        expect(added.ok).toBe(true);
        if (added.ok) {
          graph = added.value;
        }
      }

      const links = [
        {
          linkId: "link-1",
          missionId,
          kind: "derived_from" as const,
          fromNodeId: "finding-s2119",
          toNodeId: "src-bitcask",
          status: "current" as const,
          staleReason: null,
          createdAtUtc: now,
        },
        {
          linkId: "link-2",
          missionId,
          kind: "formalized_by" as const,
          fromNodeId: "finding-s2119",
          toNodeId: "spec-v1",
          status: "current" as const,
          staleReason: null,
          createdAtUtc: now,
        },
        {
          linkId: "link-3",
          missionId,
          kind: "modified_by" as const,
          fromNodeId: "cand-1",
          toNodeId: "impl-bitcask",
          status: "current" as const,
          staleReason: null,
          createdAtUtc: now,
        },
        {
          linkId: "link-4",
          missionId,
          kind: "validated_by" as const,
          fromNodeId: "finding-s2119",
          toNodeId: "verify-sonar-1",
          status: "current" as const,
          staleReason: null,
          createdAtUtc: now,
        },
        {
          linkId: "link-5",
          missionId,
          kind: "validated_by" as const,
          fromNodeId: "cand-1",
          toNodeId: "verify-sonar-1",
          status: "current" as const,
          staleReason: null,
          createdAtUtc: now,
        },
      ];

      for (const link of links) {
        const added = AddTraceLink(graph, link);
        expect(added.ok).toBe(true);
        if (added.ok) {
          graph = added.value;
        }
      }

      expect(FindCoverageGaps(graph)).toEqual([]);

      const saved = ledger.SaveTraceGraph(graph);
      expect(saved.ok).toBe(true);

      const loaded = ledger.LoadTraceGraph(missionId);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(Object.keys(loaded.value.nodes).length).toBe(6);
      expect(Object.keys(loaded.value.links).length).toBe(5);

      const specAdvanced = InvalidateLinksForSpecRevision(
        loaded.value,
        "spec-rev-2",
        "Specification updated to spec-rev-2",
      );
      expect(specAdvanced.supersededLinkIds).toEqual(["link-2", "link-4", "link-5"]);

      const snapAdvanced = InvalidateLinksForSnapshotAdvance(
        specAdvanced.graph,
        snap2,
        "Repository advanced to snap-2",
      );
      expect(snapAdvanced.invalidatedLinkIds).toEqual(["link-1", "link-3"]);

      const saveInvalidated = ledger.SaveTraceGraph(snapAdvanced.graph);
      expect(saveInvalidated.ok).toBe(true);

      const reloaded = ledger.LoadTraceGraph(missionId);
      expect(reloaded.ok).toBe(true);
      if (!reloaded.ok) return;

      expect(reloaded.value.links["link-1"]?.status).toBe("stale");
      expect(reloaded.value.links["link-4"]?.status).toBe("superseded");

      const gaps = FindCoverageGaps(reloaded.value);
      expect(gaps.length).toBe(2);
      expect(gaps.map((g) => g.nodeId)).toEqual(["cand-1", "finding-s2119"]);
    } finally {
      ledger.Close();
    }
  });
});
