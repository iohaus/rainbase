import { describe, expect, it } from "vitest";
import {
  AsArtifactId,
  AsAttemptId,
  AsFindingId,
  AsMissionRevisionId,
  AsOperationId,
  AsPropertyId,
  AsSnapshotId,
  AsSpecId,
  AsVerificationId,
  AsWorkerId,
  BeginExternalOperation,
  BeginTaskAttempt,
  MarkTaskReady,
  ReclaimExpiredLease,
  RecordExternalReceipt,
  RejectTaskAttempt,
  RecordFinding,
  RecordSpecification,
  RecordVerificationResult,
  SHA256Hex,
  SettleExternalOperation,
  ValidateMissionConsistency,
  type BeginExternalOperationInput,
  type FindingRecord,
  type Mission,
  type SpecificationRecord,
  type VerificationRecord,
} from "../../src/state/index.ts";
import { Apply, At, Code, COORDINATOR, Launched, Property, RunTask } from "../support/pure-mission.ts";
import { RecoveryMissionInput, T1, T2 } from "../support/recovery-fixtures.ts";

const SNAPSHOT = AsSnapshotId("snap-recovery");

function WithEvidence(): Mission {
  const base = RecoveryMissionInput();
  return RunTask(Launched({ ...base, initialProperties: [Property("p1")] }), T1, 10);
}

function Spec(mission: Mission, id: string, overrides: Partial<SpecificationRecord> = {}): SpecificationRecord {
  return {
    specId: AsSpecId(id),
    createdInRevision: mission.currentRevisionId,
    snapshotId: SNAPSHOT,
    artifactId: AsArtifactId("x-t1"),
    requirementIds: [],
    propertyIds: [AsPropertyId("p1")],
    assumptions: ["single host"],
    abstractionNote: "tasks and leases only",
    parentRevision: null,
    superseded: false,
    ...overrides,
  };
}

function Verification(mission: Mission, id: string, overrides: Partial<VerificationRecord> = {}): VerificationRecord {
  return {
    verificationId: AsVerificationId(id),
    createdInRevision: mission.currentRevisionId,
    propertyId: AsPropertyId("p1"),
    snapshotId: SNAPSHOT,
    specId: AsSpecId("spec-1"),
    checker: "tlc",
    toolVersion: "2.19",
    configDigest: SHA256Hex("cfg"),
    inputDigests: [SHA256Hex("spec-1")],
    status: "pass",
    completedCleanly: true,
    outputValid: true,
    inputsMatched: true,
    rawOutputArtifactId: AsArtifactId("x-t1"),
    counterexampleArtifactId: null,
    startedAtUtc: "2026-12-19T10:00:00.000Z",
    endedAtUtc: "2026-12-19T10:00:09.000Z",
    ...overrides,
  };
}

describe("Specification records", () => {
  it("binds a specification to a durable artifact and snapshot, and supersedes its parent revision", () => {
    let mission = Apply(RecordSpecification(WithEvidence(), Spec(WithEvidence(), "spec-1"), COORDINATOR, At(100)));
    mission = Apply(RecordSpecification(mission, Spec(mission, "spec-2", { parentRevision: AsSpecId("spec-1") }), COORDINATOR, At(110)));
    expect(mission.specifications["spec-1"]?.superseded).toBe(true);
    expect(mission.specifications["spec-2"]?.superseded).toBe(false);
    expect(mission.events.at(-1)).toMatchObject({ kind: "specification_recorded", inputArtifactIds: ["x-t1"] });
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });

  it("refuses duplicate, unbound, unknown-parent or foreign-revision specifications", () => {
    const mission = Apply(RecordSpecification(WithEvidence(), Spec(WithEvidence(), "spec-1"), COORDINATOR, At(100)));
    const record = (overrides: Partial<SpecificationRecord>, id = "spec-9") => Code(RecordSpecification(mission, Spec(mission, id, overrides), COORDINATOR, At(110)));
    expect(record({}, "spec-1")).toBe("DUPLICATE_SPEC_ID");
    expect(record({ snapshotId: AsSnapshotId("snap-x") })).toBe("UNKNOWN_SNAPSHOT");
    expect(record({ artifactId: AsArtifactId("x-missing") })).toBe("SPEC_ARTIFACT_NOT_DURABLE");
    expect(record({ createdInRevision: AsMissionRevisionId("rev-9") })).toBe("SPEC_REVISION_MISMATCH");
    expect(record({ parentRevision: AsSpecId("spec-ghost") })).toBe("UNKNOWN_PARENT_SPEC");
  });
});

describe("Verification results", () => {
  function WithSpec(): Mission {
    const mission = WithEvidence();
    return Apply(RecordSpecification(mission, Spec(mission, "spec-1"), COORDINATOR, At(100)));
  }

  it("records a clean pass and a failure whose counterexample is durable", () => {
    let mission = Apply(RecordVerificationResult(WithSpec(), Verification(WithSpec(), "v-pass"), COORDINATOR, At(120)));
    mission = Apply(
      RecordVerificationResult(mission, Verification(mission, "v-fail", { status: "fail", counterexampleArtifactId: AsArtifactId("x-t1") }), COORDINATOR, At(130)),
    );
    expect(mission.events.at(-1)?.outputArtifactIds).toEqual(["x-t1", "x-t1"]);
    expect(Object.keys(mission.verifications).sort()).toEqual(["v-fail", "v-pass"]);
  });

  it("never records a pass that was not a complete, valid run on matching inputs", () => {
    const mission = WithSpec();
    for (const flag of ["completedCleanly", "outputValid", "inputsMatched"] as const) {
      expect(Code(RecordVerificationResult(mission, Verification(mission, "v-x", { [flag]: false }), COORDINATOR, At(120))), flag).toBe("UNSUPPORTED_PASS");
    }
    expect(Code(RecordVerificationResult(mission, Verification(mission, "v-x", { status: "inconclusive", completedCleanly: false }), COORDINATOR, At(120)))).toBe("ok");
  });

  it("refuses results bound to unknown or mismatched specifications, properties, snapshots or non-durable evidence", () => {
    const base = WithSpec();
    const mission: Mission = { ...base, snapshots: { ...base.snapshots, "snap-other": { ...(base.snapshots[SNAPSHOT] ?? Missing()), snapshotId: AsSnapshotId("snap-other") } } };
    const recorded = Apply(RecordVerificationResult(mission, Verification(mission, "v-1"), COORDINATOR, At(120)));
    const record = (overrides: Partial<VerificationRecord>, target = mission, id = "v-9") => Code(RecordVerificationResult(target, Verification(target, id, overrides), COORDINATOR, At(130)));
    expect(record({}, recorded, "v-1")).toBe("DUPLICATE_VERIFICATION_ID");
    expect(record({ snapshotId: AsSnapshotId("snap-ghost") })).toBe("UNKNOWN_SNAPSHOT");
    expect(record({ specId: AsSpecId("spec-ghost") })).toBe("UNKNOWN_SPEC");
    expect(record({ snapshotId: AsSnapshotId("snap-other") })).toBe("SNAPSHOT_MISMATCH");
    expect(record({ propertyId: AsPropertyId("p-ghost") })).toBe("UNKNOWN_PROPERTY");
    expect(record({ rawOutputArtifactId: AsArtifactId("x-missing") })).toBe("RAW_OUTPUT_NOT_DURABLE");
    expect(record({ status: "fail", counterexampleArtifactId: AsArtifactId("x-missing") })).toBe("COUNTEREXAMPLE_NOT_DURABLE");
    expect(record({ createdInRevision: AsMissionRevisionId("rev-9") })).toBe("VERIFICATION_REVISION_MISMATCH");
  });
});

function Missing(): never {
  throw new Error("fixture record missing");
}

describe("External operation settlement", () => {
  function InFlight(): Mission {
    let mission = Apply(MarkTaskReady(WithEvidence(), T2, COORDINATOR, At(50)));
    mission = Apply(BeginTaskAttempt(mission, { taskId: T2, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("a2"), leaseDurationMs: 1_000, inputDigest: SHA256Hex("a2") }, COORDINATOR, At(60)));
    return Apply(BeginExternalOperation(mission, Operation("op-1"), COORDINATOR, At(70)));
  }

  function Operation(id: string, overrides: Partial<BeginExternalOperationInput> = {}): BeginExternalOperationInput {
    const key = SHA256Hex("write-1");
    return { operationId: AsOperationId(id), operationKey: key, taskId: T2, attemptId: AsAttemptId("a2"), kind: "write@1", externalSystem: "remote", requestDigest: key, idempotencyKey: key, appliesOnce: true, ...overrides };
  }

  it("records a receipt once and reconciles only with receipt evidence", () => {
    const mission = InFlight();
    expect(Code(SettleExternalOperation(mission, AsOperationId("op-1"), "reconciled", "looked applied", null, COORDINATOR, At(80)))).toBe("MISSING_RECEIPT");
    const completed = Apply(RecordExternalReceipt(mission, AsOperationId("op-1"), SHA256Hex("receipt"), COORDINATOR, At(80)));
    expect(completed.externalOperations["op-1"]).toMatchObject({ status: "completed", receiptDigest: SHA256Hex("receipt") });
    expect(Code(RecordExternalReceipt(completed, AsOperationId("op-1"), SHA256Hex("again"), COORDINATOR, At(81)))).toBe("INVALID_OPERATION_STATUS");
    const reconciled = Apply(SettleExternalOperation(completed, AsOperationId("op-1"), "reconciled", "receipt verified", null, COORDINATOR, At(82)));
    expect(reconciled.externalOperations["op-1"]).toMatchObject({ status: "reconciled", receiptDigest: SHA256Hex("receipt") });
    expect(Code(SettleExternalOperation(reconciled, AsOperationId("op-1"), "failed", "changed mind", null, COORDINATOR, At(83)))).toBe("INVALID_OPERATION_STATUS");
    expect(Code(RecordExternalReceipt(mission, AsOperationId("op-ghost"), SHA256Hex("r"), COORDINATOR, At(84)))).toBe("UNKNOWN_OPERATION");
    expect(Code(SettleExternalOperation(mission, AsOperationId("op-ghost"), "failed", "n/a", null, COORDINATOR, At(84)))).toBe("UNKNOWN_OPERATION");
  });

  it("never begins a second execution of a logical operation that is still outstanding or already applied", () => {
    const mission = InFlight();
    expect(Code(BeginExternalOperation(mission, Operation("op-2"), COORDINATOR, At(71)))).toBe("OPERATION_IN_FLIGHT");
    expect(Code(BeginExternalOperation(mission, Operation("op-1"), COORDINATOR, At(71)))).toBe("OPERATION_IN_FLIGHT");
    expect(Code(BeginExternalOperation(mission, Operation("op-2", { operationKey: SHA256Hex("write-2") }), COORDINATOR, At(71)))).toBe("ok");

    const completed = Apply(RecordExternalReceipt(mission, AsOperationId("op-1"), SHA256Hex("receipt"), COORDINATOR, At(80)));
    const applied = Apply(SettleExternalOperation(completed, AsOperationId("op-1"), "reconciled", "receipt verified", null, COORDINATOR, At(81)));
    for (const settled of [completed, applied]) {
      const again = BeginExternalOperation(settled, Operation("op-2"), COORDINATOR, At(90));
      expect(!again.ok && again.error).toMatchObject({ code: "OPERATION_ALREADY_APPLIED", details: { operationId: "op-1" } });
      expect(Code(BeginExternalOperation(settled, Operation("op-2", { appliesOnce: false }), COORDINATOR, At(90)))).toBe("ok");
      expect(Code(BeginExternalOperation(settled, Operation("op-1", { appliesOnce: false }), COORDINATOR, At(90)))).toBe("DUPLICATE_OPERATION_ID");
    }
    expect(applied.externalOperations["op-1"]?.receiptDigest).toBe(SHA256Hex("receipt"));
  });

  it("retries a failed operation from a new attempt as a new record with the same logical key, leaving the failed record untouched", () => {
    let mission = Apply(SettleExternalOperation(InFlight(), AsOperationId("op-1"), "failed", "remote refused the write", null, COORDINATOR, At(80)));
    mission = Apply(RejectTaskAttempt(mission, T2, AsAttemptId("a2"), "write failed", false, COORDINATOR, At(85)));
    mission = Apply(BeginTaskAttempt(mission, { taskId: T2, workerId: AsWorkerId("w1"), attemptId: AsAttemptId("a2b"), leaseDurationMs: 1_000, inputDigest: SHA256Hex("a2b") }, COORDINATOR, At(90)));
    const failedRecord = mission.externalOperations["op-1"];
    expect(Code(BeginExternalOperation(mission, Operation("op-1", { attemptId: AsAttemptId("a2b") }), COORDINATOR, At(95)))).toBe("DUPLICATE_OPERATION_ID");
    const retried = Apply(BeginExternalOperation(mission, Operation("op-2", { attemptId: AsAttemptId("a2b") }), COORDINATOR, At(95)));
    expect(retried.externalOperations["op-1"]).toEqual(failedRecord);
    expect(failedRecord).toMatchObject({ attemptId: "a2", status: "failed" });
    expect(retried.externalOperations["op-2"]).toMatchObject({ attemptId: "a2b", status: "requested", operationKey: failedRecord?.operationKey, idempotencyKey: failedRecord?.idempotencyKey });
    expect(retried.attempts["a2b"]?.externalOperationIds).toEqual(["op-2"]);
  });

  it("admits operations only from the live attempt, and never reuses an id for a different logical request", () => {
    const mission = InFlight();
    expect(Code(BeginExternalOperation(mission, Operation("op-1", { operationKey: SHA256Hex("other request") }), COORDINATOR, At(90)))).toBe("DUPLICATE_OPERATION_ID");
    expect(Code(BeginExternalOperation(mission, Operation("op-2", { attemptId: AsAttemptId("a-ghost") }), COORDINATOR, At(90)))).toBe("UNKNOWN_ATTEMPT");
    const expired = Apply(ReclaimExpiredLease(mission, T2, COORDINATOR, At(5_000)));
    expect(Code(BeginExternalOperation(expired, Operation("op-3"), COORDINATOR, At(5_010)))).toBe("ATTEMPT_NOT_AUTHORIZED");
  });
});

describe("Findings", () => {
  function Finding(overrides: Partial<FindingRecord> = {}): FindingRecord {
    return {
      findingId: AsFindingId("f-1"),
      createdInRevision: AsMissionRevisionId("rev-1"),
      propertyId: null,
      snapshotId: SNAPSHOT,
      evidenceArtifactIds: [AsArtifactId("x-t1")],
      summary: "Lease can outlive its fence",
      status: "confirmed",
      basis: "checker counterexample and source read",
      reproductionArtifactId: null,
      outcome: "implementation_defect",
      ...overrides,
    };
  }

  it("confirms a finding only with durable evidence from the same snapshot", () => {
    const mission = WithEvidence();
    expect(Code(RecordFinding(mission, Finding(), COORDINATOR, At(100)))).toBe("ok");
    expect(Code(RecordFinding(mission, Finding({ evidenceArtifactIds: [] }), COORDINATOR, At(100)))).toBe("FINDING_WITHOUT_EVIDENCE");
    expect(Code(RecordFinding(mission, Finding({ status: "candidate", evidenceArtifactIds: [] }), COORDINATOR, At(100)))).toBe("ok");
    expect(Code(RecordFinding(mission, Finding({ evidenceArtifactIds: [AsArtifactId("x-missing")] }), COORDINATOR, At(100)))).toBe("EVIDENCE_NOT_DURABLE");
    expect(Code(RecordFinding(mission, Finding({ snapshotId: AsSnapshotId("snap-x") }), COORDINATOR, At(100)))).toBe("UNKNOWN_SNAPSHOT");
    expect(Code(RecordFinding(mission, Finding({ reproductionArtifactId: AsArtifactId("x-missing") }), COORDINATOR, At(100)))).toBe("REPRO_NOT_DURABLE");
    const other: Mission = { ...mission, snapshots: { ...mission.snapshots, "snap-other": { ...(mission.snapshots[SNAPSHOT] ?? Missing()), snapshotId: AsSnapshotId("snap-other") } } };
    expect(Code(RecordFinding(other, Finding({ snapshotId: AsSnapshotId("snap-other") }), COORDINATOR, At(100)))).toBe("SNAPSHOT_MISMATCH");
  });

  it("never replaces a recorded finding under the same id", () => {
    const recorded = Apply(RecordFinding(WithEvidence(), Finding(), COORDINATOR, At(100)));
    const rewrite = RecordFinding(recorded, Finding({ summary: "Nothing to see", outcome: "excluded_by_assumption" }), COORDINATOR, At(110));
    expect(Code(rewrite)).toBe("DUPLICATE_FINDING_ID");
    expect(recorded.findings["f-1"]).toMatchObject({ summary: "Lease can outlive its fence", outcome: "implementation_defect" });
    expect(recorded.events.filter((event) => event.kind === "finding_recorded")).toHaveLength(1);
  });
});
