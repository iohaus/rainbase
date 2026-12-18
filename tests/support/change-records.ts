import { AsApprovalId, AsArtifactId, AsChangeId, AsFindingId, AsMissionRevisionId, AsPolicyId, AsSnapshotId, SHA256Hex, type ChangeRecord } from "../../src/state/index.ts";

export function MakeChangeRecord(status: ChangeRecord["status"], commit: string, base = "a".repeat(40)): ChangeRecord {
  return {
    changeId: AsChangeId("m-1:change:1"),
    createdInRevision: AsMissionRevisionId("rev-1"),
    findingId: AsFindingId("f-1"),
    snapshotId: AsSnapshotId("snap-1"),
    permittedPaths: ["src/lib"],
    intendedEffect: "Remove the unused variable",
    acceptanceCriteria: "Tests pass",
    requiredChecks: ["build_and_tests", "sonarqube_quality_gate"],
    remediationClass: "maintainability",
    declaredRisk: "low_bounded",
    proposedBy: { actorId: "planner", role: "agent" },
    scopeDigest: SHA256Hex("scope"),
    status,
    authorization: { basis: "human_approval", policyId: AsPolicyId("pol-1"), approvalId: AsApprovalId("apr-1") },
    candidate: { commit, baseCommit: base, changedPaths: [{ path: "src/lib/format.ts", kind: "modified" }], diffDigest: SHA256Hex("diff"), diffArtifactId: AsArtifactId("x-diff") },
    checkResults: [],
    closingReason: null,
  };
}
