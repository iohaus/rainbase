import { describe, expect, it } from "vitest";
import {
  AddSupportingTasks,
  ApplyMissionRevision,
  AsApprovalId,
  AsApprovalRequestId,
  AsApprovalRevocationId,
  AsArtifactId,
  AsAttemptId,
  AsChangeId,
  AsFindingId,
  AsMissionId,
  AsMissionRevisionId,
  AsOperationId,
  AsPolicyId,
  AsProcessIncarnationId,
  AsSnapshotId,
  AsTaskId,
  AsWorkerId,
  AuthorizeCodeChange,
  BeginExternalOperation,
  BeginTaskAttempt,
  Canonicalize,
  CheckedAdd,
  CheckedMul,
  CheckedSub,
  CommitTaskOutcome,
  ComputeMonotonicDeltaMs,
  ComputeScopeDigest,
  ComputeTaskKey,
  FailMission,
  FinalizeArtifact,
  FinalizeMission,
  ForkSuccessorMission,
  InitializeMission,
  LaunchMission,
  MarkMissionWaiting,
  MarkTaskReady,
  OpenApprovalRequest,
  ReclaimExpiredLease,
  RecordElapsedTime,
  RecordFinding,
  RecordHumanDecision,
  RecordStagedArtifact,
  RecoverMissionSession,
  RevokeHumanDecision,
  SetFinalReport,
  SettleExternalOperation,
  SHA256Hex,
  TransitionCodeChange,
  ValidateMissionConsistency,
  VerifyAttemptOutput,
  type Actor,
  type ClockReading,
  type Mission,
  type RunPolicy,
  type SourceSnapshot,
  type TaskDefinition,
} from "../../src/state/index.ts";

const HUMAN_ACTOR: Actor = { actorId: "joe", role: "human" };
const COORDINATOR_ACTOR: Actor = { actorId: "rainbase-coordinator", role: "coordinator" };
const AGENT_ACTOR: Actor = { actorId: "triage-agent-1", role: "agent" };

function MakeClock(monotonicMs: number, incarnation = "proc-1", wallClockUtc = "2026-12-18T10:00:00.000Z"): ClockReading {
  return {
    monotonicMs,
    wallClockUtc,
    clockSource: "test.monotonic",
    processIncarnation: AsProcessIncarnationId(incarnation),
  };
}

function MakePolicy(): RunPolicy {
  return {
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
    maxArtifactBytes: 1_048_576,
    allowedMediaTypes: ["application/json", "text/markdown"],
    delegationLimit: 10,
    writeScope: ["src/"],
    networkScope: ["https://sonarcloud.io"],
    maxEvidenceGapSeconds: 900,
    allowDynamicPlanning: true,
    evidenceRuleSet: "strict-v1",
  };
}

function MakeSnapshot(id = "snap-1"): SourceSnapshot {
  return {
    snapshotId: AsSnapshotId(id),
    repository: "iohaus/rainbase",
    commit: "a".repeat(40),
    treeDigest: SHA256Hex("tree-1"),
    dependencyDigest: SHA256Hex("deps-1"),
    buildConfigDigest: SHA256Hex("build-1"),
    submoduleDigests: {},
    workingTreeDigest: null,
  };
}

function MakeTaskDefinition(id: string, deps: readonly string[] = [], revision = "rev-1", snap = "snap-1"): TaskDefinition {
  const missionId = AsMissionId("m-1");
  const snapshotId = AsSnapshotId(snap);
  const key = ComputeTaskKey({
    missionId,
    kind: "sonarqube_triage",
    snapshotId,
    inputs: [],
    specRevision: null,
    contractVersion: `v1-${id}`,
  });
  if (!key.ok) {
    throw new Error(key.error.message);
  }
  return {
    taskId: AsTaskId(id),
    taskKey: key.value,
    createdInRevision: AsMissionRevisionId(revision),
    kind: "sonarqube_triage",
    snapshotId,
    inputs: [],
    specRevision: null,
    dependencies: deps.map(AsTaskId),
    role: "triage",
    acceptanceRule: "triage-schema-v1",
    contractVersion: `v1-${id}`,
    budget: {
      maxDurationMs: 30_000,
      maxTokens: 10_000,
      maxRetries: 2,
      maxArtifacts: 5,
      maxDelegations: 2,
    },
    writeScope: [],
  };
}

function CreateBaseMission(): Mission {
  const clock = MakeClock(0);
  const policy = MakePolicy();
  const snapshot = MakeSnapshot();
  const t1 = MakeTaskDefinition("t1");
  const t2 = MakeTaskDefinition("t2", ["t1"]);
  const created = InitializeMission(
    {
      missionId: AsMissionId("m-1"),
      initialRevision: {
        revisionId: AsMissionRevisionId("rev-1"),
        missionId: AsMissionId("m-1"),
        parentRevisionId: null,
        objective: "Triage SonarQube issues",
        targetRule: "pinned-main",
        requiredTaskIds: [t1.taskId, t2.taskId],
        requiredPropertyIds: [],
        policyId: policy.policyId,
        crewConfigDigest: SHA256Hex("crew-v1"),
        createdBy: HUMAN_ACTOR,
        approvalId: null,
        priorEvidenceNote: null,
        createdAtUtc: clock.wallClockUtc,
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
    },
    HUMAN_ACTOR,
    clock,
  );
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return created.value.mission;
}

describe("Canonical serialization, checked arithmetic, and monotonic timing", () => {
  it("produces identical canonical JSON regardless of object key order", () => {
    const left = Canonicalize({ b: 1, a: { d: true, c: [1, 2] } });
    const right = Canonicalize({ a: { c: [1, 2], d: true }, b: 1 });
    expect(left.ok && right.ok).toBe(true);
    if (left.ok && right.ok) {
      expect(left.value).toBe(right.value);
    }
  });

  it("rejects safe-integer overflow and underflow", () => {
    expect(CheckedAdd(Number.MAX_SAFE_INTEGER, 1).ok).toBe(false);
    expect(CheckedSub(Number.MIN_SAFE_INTEGER, 1).ok).toBe(false);
    expect(CheckedMul(Number.MAX_SAFE_INTEGER, 2).ok).toBe(false);
  });

  it("rejects backward monotonic readings and keeps uptime independent of wall-clock jumps", () => {
    const backward = ComputeMonotonicDeltaMs(
      1000,
      900,
      AsProcessIncarnationId("proc-1"),
      AsProcessIncarnationId("proc-1"),
      "test.monotonic",
      "test.monotonic",
    );
    expect(backward.ok).toBe(false);

    let mission = CreateBaseMission();
    const launched = LaunchMission(mission, HUMAN_ACTOR, MakeClock(100));
    expect(launched.ok).toBe(true);
    if (!launched.ok) return;
    mission = launched.value.mission;

    const advanced = RecordElapsedTime(mission, COORDINATOR_ACTOR, MakeClock(600, "proc-1", "2020-01-01T00:00:00.000Z"));
    expect(advanced.ok).toBe(true);
    if (!advanced.ok) return;
    expect(advanced.value.mission.session.continuousActiveMs).toBe(600);
  });
});

describe("Mission lifecycle, fencing, approvals, external operations, and change gates", () => {
  it("rejects task commit from a stale worker after its lease is reclaimed", () => {
    let mission = CreateBaseMission();
    const s1 = LaunchMission(mission, HUMAN_ACTOR, MakeClock(10));
    if (!s1.ok) throw new Error(s1.error.message);
    mission = s1.value.mission;

    const r1 = MarkTaskReady(mission, AsTaskId("t1"), COORDINATOR_ACTOR, MakeClock(20));
    if (!r1.ok) throw new Error(r1.error.message);
    mission = r1.value.mission;

    const a1 = BeginTaskAttempt(
      mission,
      {
        taskId: AsTaskId("t1"),
        workerId: AsWorkerId("w1"),
        attemptId: AsAttemptId("a1"),
        leaseDurationMs: 100,
        inputDigest: SHA256Hex("in-1"),
      },
      COORDINATOR_ACTOR,
      MakeClock(30),
    );
    if (!a1.ok) throw new Error(a1.error.message);
    mission = a1.value.mission;

    const artDigest = SHA256Hex("artifact-1");
    const st1 = RecordStagedArtifact(
      mission,
      {
        artifactId: AsArtifactId("x1"),
        attemptId: AsAttemptId("a1"),
        digest: artDigest,
        mediaType: "application/json",
        sizeBytes: 128,
      },
      COORDINATOR_ACTOR,
      MakeClock(40),
    );
    if (!st1.ok) throw new Error(st1.error.message);
    mission = st1.value.mission;

    const fin1 = FinalizeArtifact(mission, AsArtifactId("x1"), artDigest, COORDINATOR_ACTOR, MakeClock(50));
    if (!fin1.ok) throw new Error(fin1.error.message);
    mission = fin1.value.mission;

    const ver1 = VerifyAttemptOutput(mission, AsTaskId("t1"), AsAttemptId("a1"), AsArtifactId("x1"), true, COORDINATOR_ACTOR, MakeClock(60));
    if (!ver1.ok) throw new Error(ver1.error.message);
    mission = ver1.value.mission;

    const exp = ReclaimExpiredLease(mission, AsTaskId("t1"), COORDINATOR_ACTOR, MakeClock(200));
    if (!exp.ok) throw new Error(exp.error.message);
    mission = exp.value.mission;

    const staleCommit = CommitTaskOutcome(mission, AsTaskId("t1"), AsAttemptId("a1"), AsArtifactId("x1"), COORDINATOR_ACTOR, MakeClock(210));
    expect(staleCommit.ok).toBe(false);
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });

  it("rejects approval replay, non-human approval decisions, and revision of finished missions", () => {
    let mission = CreateBaseMission();
    const scopeDigest = ComputeScopeDigest({ revisionId: "rev-2", requiredTaskIds: ["t1"] });
    if (!scopeDigest.ok) throw new Error(scopeDigest.error.message);

    const req = OpenApprovalRequest(
      mission,
      {
        requestId: AsApprovalRequestId("req-1"),
        missionId: mission.missionId,
        revisionId: mission.currentRevisionId,
        requestedBy: AGENT_ACTOR,
        actionKind: "mission_revision",
        scopeDigest: scopeDigest.value,
        targetRefs: ["rev-2"],
        rationale: "Narrow scope to t1",
        blocking: true,
        singleUse: true,
        createdAtUtc: "2026-12-18T10:00:00.000Z",
        expiresAtUtc: "2026-12-18T12:00:00.000Z",
      },
      COORDINATOR_ACTOR,
      MakeClock(10),
    );
    if (!req.ok) throw new Error(req.error.message);
    mission = req.value.mission;
    expect(mission.needsHumanDecision).toBe(true);

    const agentApprove = RecordHumanDecision(
      mission,
      {
        approvalId: AsApprovalId("app-1"),
        requestId: AsApprovalRequestId("req-1"),
        decision: "approved",
        expiresAtUtc: "2026-12-18T12:00:00.000Z",
      },
      AGENT_ACTOR,
      MakeClock(20),
    );
    expect(agentApprove.ok).toBe(false);

    const humanApprove = RecordHumanDecision(
      mission,
      {
        approvalId: AsApprovalId("app-1"),
        requestId: AsApprovalRequestId("req-1"),
        decision: "approved",
        expiresAtUtc: "2026-12-18T12:00:00.000Z",
      },
      HUMAN_ACTOR,
      MakeClock(25),
    );
    if (!humanApprove.ok) throw new Error(humanApprove.error.message);
    mission = humanApprove.value.mission;
    expect(mission.needsHumanDecision).toBe(false);

    const revised = ApplyMissionRevision(
      mission,
      {
        nextRevision: {
          revisionId: AsMissionRevisionId("rev-2"),
          missionId: mission.missionId,
          parentRevisionId: AsMissionRevisionId("rev-1"),
          objective: "Narrowed scope",
          targetRule: "pinned-main",
          requiredTaskIds: [AsTaskId("t1")],
          requiredPropertyIds: [],
          policyId: AsPolicyId("pol-1"),
          crewConfigDigest: SHA256Hex("crew-v1"),
          createdBy: HUMAN_ACTOR,
          approvalId: AsApprovalId("app-1"),
          priorEvidenceNote: "Prior rev-1 artifacts remain applicable",
          createdAtUtc: "2026-12-18T10:01:00.000Z",
        },
        revisionScopeDigest: scopeDigest.value,
        approvalId: AsApprovalId("app-1"),
      },
      HUMAN_ACTOR,
      MakeClock(30),
    );
    if (!revised.ok) throw new Error(revised.error.message);
    mission = revised.value.mission;

    const replay = ApplyMissionRevision(
      mission,
      {
        nextRevision: {
          revisionId: AsMissionRevisionId("rev-3"),
          missionId: mission.missionId,
          parentRevisionId: AsMissionRevisionId("rev-2"),
          objective: "Replayed",
          targetRule: "pinned-main",
          requiredTaskIds: [AsTaskId("t1")],
          requiredPropertyIds: [],
          policyId: AsPolicyId("pol-1"),
          crewConfigDigest: SHA256Hex("crew-v1"),
          createdBy: HUMAN_ACTOR,
          approvalId: AsApprovalId("app-1"),
          priorEvidenceNote: "Replayed",
          createdAtUtc: "2026-12-18T10:02:00.000Z",
        },
        revisionScopeDigest: scopeDigest.value,
        approvalId: AsApprovalId("app-1"),
      },
      HUMAN_ACTOR,
      MakeClock(40),
    );
    expect(replay.ok).toBe(false);

    const revoked = RevokeHumanDecision(mission, AsApprovalRevocationId("rv-1"), AsApprovalId("app-1"), "superseded", HUMAN_ACTOR, MakeClock(50));
    expect(revoked.ok).toBe(true);

    const failed = FailMission(mission, "unrecoverable", COORDINATOR_ACTOR, MakeClock(60));
    if (!failed.ok) throw new Error(failed.error.message);
    mission = failed.value.mission;

    const successor = ForkSuccessorMission(
      mission,
      {
        missionId: AsMissionId("m-2"),
        initialRevision: {
          revisionId: AsMissionRevisionId("rev-1"),
          missionId: AsMissionId("m-2"),
          parentRevisionId: null,
          objective: "Continue after failure",
          targetRule: "pinned-main",
          requiredTaskIds: [],
          requiredPropertyIds: [],
          policyId: AsPolicyId("pol-1"),
          crewConfigDigest: SHA256Hex("crew-v1"),
          createdBy: HUMAN_ACTOR,
          approvalId: null,
          priorEvidenceNote: null,
          createdAtUtc: "2026-12-18T10:05:00.000Z",
        },
        policy: MakePolicy(),
        initialSnapshot: MakeSnapshot(),
        initialTasks: [],
        initialSpecifications: [],
        initialProperties: [],
        initialWorkers: [],
      },
      "Continue after failed m-1",
      HUMAN_ACTOR,
      MakeClock(70),
    );
    expect(successor.ok).toBe(true);
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });

  it("blocks blind retries on unknown external operations and requires commit-bound checks before review_ready", () => {
    let mission = CreateBaseMission();
    const s = LaunchMission(mission, HUMAN_ACTOR, MakeClock(10));
    if (!s.ok) throw new Error(s.error.message);
    mission = s.value.mission;

    const r = MarkTaskReady(mission, AsTaskId("t1"), COORDINATOR_ACTOR, MakeClock(20));
    if (!r.ok) throw new Error(r.error.message);
    mission = r.value.mission;

    const a = BeginTaskAttempt(
      mission,
      {
        taskId: AsTaskId("t1"),
        workerId: AsWorkerId("w1"),
        attemptId: AsAttemptId("a1"),
        leaseDurationMs: 1000,
        inputDigest: SHA256Hex("in"),
      },
      COORDINATOR_ACTOR,
      MakeClock(30),
    );
    if (!a.ok) throw new Error(a.error.message);
    mission = a.value.mission;

    const opKey = SHA256Hex("op-key-1");
    const req = BeginExternalOperation(
      mission,
      {
        operationId: AsOperationId("op-1"),
        operationKey: opKey,
        taskId: AsTaskId("t1"),
        attemptId: AsAttemptId("a1"),
        kind: "tirion_edit",
        externalSystem: "tirion",
        requestDigest: SHA256Hex("req-body"),
        idempotencyKey: "idem-1",
      },
      COORDINATOR_ACTOR,
      MakeClock(40),
    );
    if (!req.ok) throw new Error(req.error.message);
    mission = req.value.mission;

    const unk = SettleExternalOperation(
      mission,
      AsOperationId("op-1"),
      "unknown",
      "Process terminated mid-call",
      null,
      COORDINATOR_ACTOR,
      MakeClock(50),
    );
    if (!unk.ok) throw new Error(unk.error.message);
    mission = unk.value.mission;

    const blindRetry = BeginExternalOperation(
      mission,
      {
        operationId: AsOperationId("op-2"),
        operationKey: opKey,
        taskId: AsTaskId("t1"),
        attemptId: AsAttemptId("a1"),
        kind: "tirion_edit",
        externalSystem: "tirion",
        requestDigest: SHA256Hex("req-body"),
        idempotencyKey: "idem-1",
      },
      COORDINATOR_ACTOR,
      MakeClock(60),
    );
    expect(blindRetry.ok).toBe(false);

    const artDigest = SHA256Hex("ev-1");
    const st = RecordStagedArtifact(
      mission,
      {
        artifactId: AsArtifactId("x1"),
        attemptId: AsAttemptId("a1"),
        digest: artDigest,
        mediaType: "application/json",
        sizeBytes: 64,
      },
      COORDINATOR_ACTOR,
      MakeClock(70),
    );
    if (!st.ok) throw new Error(st.error.message);
    mission = st.value.mission;
    const cm = FinalizeArtifact(mission, AsArtifactId("x1"), artDigest, COORDINATOR_ACTOR, MakeClock(80));
    if (!cm.ok) throw new Error(cm.error.message);
    mission = cm.value.mission;

    const find = RecordFinding(
      mission,
      {
        findingId: AsFindingId("f1"),
        createdInRevision: mission.currentRevisionId,
        propertyId: null,
        snapshotId: AsSnapshotId("snap-1"),
        evidenceArtifactIds: [AsArtifactId("x1")],
        summary: "Unused variable in foo.ts",
        status: "confirmed",
        basis: "SonarQube + source read",
        reproductionArtifactId: null,
        outcome: "implementation_defect",
      },
      COORDINATOR_ACTOR,
      MakeClock(90),
    );
    if (!find.ok) throw new Error(find.error.message);
    mission = find.value.mission;

    const authChange = AuthorizeCodeChange(
      mission,
      {
        change: {
          changeId: AsChangeId("c1"),
          createdInRevision: mission.currentRevisionId,
          findingId: AsFindingId("f1"),
          snapshotId: AsSnapshotId("snap-1"),
          permittedPaths: ["src/foo.ts"],
          intendedEffect: "Remove unused variable",
          acceptanceCriteria: "Tests and SonarQube pass",
          requiredChecks: ["vitest", "sonarqube"],
          status: "proposed",
          authorizationApprovalId: null,
          candidateCommit: null,
          checkSummary: null,
        },
        scopeDigest: SHA256Hex("c1-scope"),
        approvalId: null,
        withinPreApprovedPolicy: true,
      },
      COORDINATOR_ACTOR,
      MakeClock(100),
    );
    if (!authChange.ok) throw new Error(authChange.error.message);
    mission = authChange.value.mission;

    const exec = TransitionCodeChange(mission, AsChangeId("c1"), "executing", null, COORDINATOR_ACTOR, MakeClock(110));
    if (!exec.ok) throw new Error(exec.error.message);
    mission = exec.value.mission;

    const val = TransitionCodeChange(mission, AsChangeId("c1"), "validating", null, COORDINATOR_ACTOR, MakeClock(120));
    if (!val.ok) throw new Error(val.error.message);
    mission = val.value.mission;

    const mismatchedGate = TransitionCodeChange(
      mission,
      AsChangeId("c1"),
      "review_ready",
      {
        candidateCommit: "b".repeat(40),
        diffWithinPermittedPaths: true,
        requiredTestsPassed: true,
        formalChecksPassed: true,
        qualityGateCommit: "c".repeat(40),
        qualityGatePassed: true,
        provenanceVerified: true,
      },
      COORDINATOR_ACTOR,
      MakeClock(130),
    );
    expect(mismatchedGate.ok).toBe(false);

    const validReview = TransitionCodeChange(
      mission,
      AsChangeId("c1"),
      "review_ready",
      {
        candidateCommit: "b".repeat(40),
        diffWithinPermittedPaths: true,
        requiredTestsPassed: true,
        formalChecksPassed: true,
        qualityGateCommit: "b".repeat(40),
        qualityGatePassed: true,
        provenanceVerified: true,
      },
      COORDINATOR_ACTOR,
      MakeClock(140),
    );
    expect(validReview.ok).toBe(true);
    if (validReview.ok) {
      expect(ValidateMissionConsistency(validReview.value.mission)).toEqual([]);
    }
  });

  it("keeps supporting tasks out of required obligations and preserves committed work across session recovery", () => {
    let mission = CreateBaseMission();
    const s = LaunchMission(mission, HUMAN_ACTOR, MakeClock(10));
    if (!s.ok) throw new Error(s.error.message);
    mission = s.value.mission;

    const extra = MakeTaskDefinition("t3", ["t1"]);
    const planned = AddSupportingTasks(mission, [extra], AGENT_ACTOR, MakeClock(15));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    mission = planned.value.mission;
    expect(mission.revisions[mission.currentRevisionId]?.requiredTaskIds).toEqual([
      AsTaskId("t1"),
      AsTaskId("t2"),
    ]);

    const waited = MarkMissionWaiting(
      mission,
      {
        dependencyId: "sonarqube-api",
        source: "http-probe",
        reason: "503 transient",
        retryRule: "exp-backoff",
        nextCheckMonotonicMs: 500,
        observedAtUtc: "2026-12-18T10:00:01.000Z",
      },
      COORDINATOR_ACTOR,
      MakeClock(20),
    );
    expect(waited.ok).toBe(true);

    const r1 = MarkTaskReady(mission, AsTaskId("t1"), COORDINATOR_ACTOR, MakeClock(25));
    if (!r1.ok) throw new Error(r1.error.message);
    mission = r1.value.mission;

    const a1 = BeginTaskAttempt(
      mission,
      {
        taskId: AsTaskId("t1"),
        workerId: AsWorkerId("w1"),
        attemptId: AsAttemptId("a1"),
        leaseDurationMs: 1000,
        inputDigest: SHA256Hex("in-1"),
      },
      COORDINATOR_ACTOR,
      MakeClock(30),
    );
    if (!a1.ok) throw new Error(a1.error.message);
    mission = a1.value.mission;

    const d1 = SHA256Hex("art-1");
    const st1 = RecordStagedArtifact(
      mission,
      {
        artifactId: AsArtifactId("x1"),
        attemptId: AsAttemptId("a1"),
        digest: d1,
        mediaType: "application/json",
        sizeBytes: 32,
      },
      COORDINATOR_ACTOR,
      MakeClock(35),
    );
    if (!st1.ok) throw new Error(st1.error.message);
    mission = st1.value.mission;
    const cm1 = FinalizeArtifact(mission, AsArtifactId("x1"), d1, COORDINATOR_ACTOR, MakeClock(40));
    if (!cm1.ok) throw new Error(cm1.error.message);
    mission = cm1.value.mission;
    const cp1 = VerifyAttemptOutput(mission, AsTaskId("t1"), AsAttemptId("a1"), AsArtifactId("x1"), true, COORDINATOR_ACTOR, MakeClock(45));
    if (!cp1.ok) throw new Error(cp1.error.message);
    mission = cp1.value.mission;
    const ct1 = CommitTaskOutcome(mission, AsTaskId("t1"), AsAttemptId("a1"), AsArtifactId("x1"), COORDINATOR_ACTOR, MakeClock(50));
    if (!ct1.ok) throw new Error(ct1.error.message);
    mission = ct1.value.mission;

    const rec = RecoverMissionSession(mission, COORDINATOR_ACTOR, MakeClock(0, "proc-2"));
    if (!rec.ok) throw new Error(rec.error.message);
    mission = rec.value.mission;
    expect(mission.tasks[AsTaskId("t1")]?.status).toBe("committed");
    expect(mission.tasks[AsTaskId("t1")]?.committedArtifactId).toBe(AsArtifactId("x1"));
    expect(mission.session.incarnationId).toBe(AsProcessIncarnationId("proc-2"));
    expect(mission.session.continuousActiveMs).toBe(0);

    const attach = SetFinalReport(mission, AsArtifactId("x1"), COORDINATOR_ACTOR, MakeClock(10, "proc-2"));
    if (!attach.ok) throw new Error(attach.error.message);
    mission = attach.value.mission;

    const prematureComplete = FinalizeMission(mission, COORDINATOR_ACTOR, MakeClock(20, "proc-2"));
    expect(prematureComplete.ok).toBe(false);
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });
});
