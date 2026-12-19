import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ActivePolicy,
  ApplyMissionRevision,
  AsApprovalId,
  AsApprovalRequestId,
  AsMissionRevisionId,
  AsPolicyId,
  Canonicalize,
  MAX_APPROVAL_DOCUMENT_BYTES,
  OpenApprovalRequest,
  RecordHumanDecision,
  RevisionApprovalScopeFor,
  SHA256Hex,
  ValidateMissionConsistency,
  type CanonicalValue,
  type Digest,
  type Mission,
  type MissionRevision,
  type RunPolicy,
} from "../../src/state/index.ts";
import { Apply, At, Code, COORDINATOR, HUMAN, Launched } from "../support/pure-mission.ts";
import { T1, T2 } from "../support/recovery-fixtures.ts";

const APPROVAL = AsApprovalId("app-rev-2");

function Revision(mission: Mission, overrides: Partial<MissionRevision> = {}): MissionRevision {
  const current = mission.revisions[mission.currentRevisionId];
  if (current === undefined) throw new Error("fixture revision missing");
  return {
    ...current,
    revisionId: AsMissionRevisionId("rev-2"),
    parentRevisionId: mission.currentRevisionId,
    objective: "Narrow the mission to the first task",
    requiredTaskIds: [T1],
    createdBy: HUMAN,
    approvalId: APPROVAL,
    priorEvidenceNote: "Committed work on t1 remains applicable",
    createdAtUtc: "2026-12-19T10:05:00.000Z",
    ...overrides,
  };
}

function TighterPolicy(mission: Mission, overrides: Partial<RunPolicy> = {}): RunPolicy {
  const current = ActivePolicy(mission);
  if (current === undefined) throw new Error("fixture policy missing");
  return { ...current, policyId: AsPolicyId("pol-2"), tokenBudget: current.tokenBudget - 1, ...overrides };
}

function Approved(mission: Mission, revision: MissionRevision, policy: RunPolicy, singleUse = true): Mission {
  const scope = RevisionApprovalScopeFor(revision, policy);
  if (!scope.ok) throw new Error(scope.error.message);
  const requested = Apply(
    OpenApprovalRequest(
      mission,
      {
        requestId: AsApprovalRequestId("req-rev-2"),
        missionId: mission.missionId,
        revisionId: mission.currentRevisionId,
        requestedBy: COORDINATOR,
        actionKind: scope.value.actionKind,
        scopeDigest: scope.value.scopeDigest,
        scopeDocument: scope.value.scopeDocument,
        targetRefs: scope.value.targetRefs,
        rationale: "Narrow scope",
        blocking: true,
        singleUse,
        createdAtUtc: "2026-12-19T10:04:00.000Z",
        expiresAtUtc: null,
      },
      COORDINATOR,
      At(40),
    ),
  );
  return Apply(RecordHumanDecision(requested, { approvalId: APPROVAL, requestId: AsApprovalRequestId("req-rev-2"), decision: "approved", expiresAtUtc: null }, HUMAN, At(50)));
}

describe("Mission revision authority", () => {
  it("installs exactly the revision and policy the human approved, and records the approval use", () => {
    const mission = Launched();
    const revision = Revision(mission, { policyId: AsPolicyId("pol-2") });
    const policy = TighterPolicy(mission);
    const scope = RevisionApprovalScopeFor(revision, policy);
    if (!scope.ok) throw new Error(scope.error.message);
    const revised = Apply(ApplyMissionRevision(Approved(mission, revision, policy), { nextRevision: revision, approvalId: APPROVAL, newPolicy: policy }, HUMAN, At(60)));
    expect(revised.currentRevisionId).toBe("rev-2");
    expect(ActivePolicy(revised)).toEqual(policy);
    const event = revised.events.at(-1);
    expect(event).toMatchObject({ kind: "mission_revised", approvalId: APPROVAL, details: { revisionScopeDigest: scope.value.scopeDigest } });
    expect(revised.approvalConsumptions).toEqual([expect.objectContaining({ approvalId: APPROVAL, eventId: event?.eventId, actionDigest: scope.value.scopeDigest })]);
    expect(ValidateMissionConsistency(revised)).toEqual([]);
  });

  it("refuses a revision or policy that differs in any way from what was approved", () => {
    const mission = Launched();
    const revision = Revision(mission, { policyId: AsPolicyId("pol-2") });
    const policy = TighterPolicy(mission);
    const approved = Approved(mission, revision, policy);
    const apply = (nextRevision: MissionRevision, newPolicy: RunPolicy) => Code(ApplyMissionRevision(approved, { nextRevision, approvalId: APPROVAL, newPolicy }, HUMAN, At(60)));
    expect(apply(Revision(mission, { policyId: AsPolicyId("pol-2"), requiredTaskIds: [T1, T2] }), policy)).toBe("APPROVAL_SCOPE_MISMATCH");
    expect(apply(Revision(mission, { policyId: AsPolicyId("pol-2"), objective: "Something broader" }), policy)).toBe("APPROVAL_SCOPE_MISMATCH");
    expect(apply(Revision(mission, { policyId: AsPolicyId("pol-2"), crewConfigDigest: SHA256Hex("other crew") }), policy)).toBe("APPROVAL_SCOPE_MISMATCH");
    expect(apply(revision, { ...policy, tokenBudget: policy.tokenBudget + 1_000_000 })).toBe("APPROVAL_SCOPE_MISMATCH");
    expect(apply(revision, { ...policy, writeScope: [...policy.writeScope, "/"] })).toBe("APPROVAL_SCOPE_MISMATCH");
    expect(apply(revision, policy)).toBe("ok");
  });

  it("does not depend on the approval that the revision will carry", () => {
    const mission = Launched();
    const policy = TighterPolicy(mission);
    const one = RevisionApprovalScopeFor(Revision(mission, { approvalId: AsApprovalId("a") }), policy);
    const two = RevisionApprovalScopeFor(Revision(mission, { approvalId: null }), policy);
    expect(one.ok && two.ok && one.value.scopeDigest === two.value.scopeDigest).toBe(true);
    expect(one.ok && one.value).toMatchObject({ actionKind: "mission_revision", targetRefs: ["rev-2"] });
  });

  it("does not depend on the order in which set-valued fields are listed", async () => {
    const mission = Launched();
    const policy = TighterPolicy(mission);
    const scopes = fc.uniqueArray(fc.stringMatching(/^\/w\/[a-z]{1,6}$/), { maxLength: 5 });
    await fc.assert(
      fc.property(scopes, scopes, fc.uniqueArray(fc.constantFrom(T1, T2), { maxLength: 2 }), (writeScope, networkScope, requiredTaskIds) => {
        const forward = RevisionApprovalScopeFor(Revision(mission, { requiredTaskIds }), { ...policy, writeScope, networkScope });
        const reversed = RevisionApprovalScopeFor(Revision(mission, { requiredTaskIds: [...requiredTaskIds].reverse() }), {
          ...policy,
          writeScope: [...writeScope].reverse(),
          networkScope: [...networkScope].reverse(),
        });
        expect(forward.ok && reversed.ok && forward.value.scopeDigest === reversed.value.scopeDigest).toBe(true);
      }),
    );
  });

  it("validates a new policy as strictly as mission creation and never replaces an existing policy", () => {
    const mission = Launched();
    const existing = ActivePolicy(mission);
    if (existing === undefined) throw new Error("fixture policy missing");
    const attempt = (policy: RunPolicy, revision = Revision(mission, { policyId: policy.policyId })) =>
      Code(ApplyMissionRevision(Approved(mission, revision, policy), { nextRevision: revision, approvalId: APPROVAL, newPolicy: policy }, HUMAN, At(60)));
    expect(attempt({ ...existing, tokenBudget: 1 })).toBe("DUPLICATE_POLICY_ID");
    expect(attempt(TighterPolicy(mission, { workerLimit: 0 }))).toBe("NON_POSITIVE_INTEGER");
    expect(attempt(TighterPolicy(mission, { taskTimeoutMs: 1_000 }))).toBe("TASK_TIMEOUT_EXCEEDS_POLICY");
    expect(attempt(TighterPolicy(mission), Revision(mission))).toBe("POLICY_MISMATCH");
  });

  it("refuses to reuse a revision approval once the revision it authorized is installed", () => {
    const mission = Launched();
    const revision = Revision(mission);
    const policy = ActivePolicy(mission);
    if (policy === undefined) throw new Error("fixture policy missing");
    const revised = Apply(ApplyMissionRevision(Approved(mission, revision, policy), { nextRevision: revision, approvalId: APPROVAL }, HUMAN, At(60)));
    const replay = Revision(revised, { revisionId: AsMissionRevisionId("rev-3"), parentRevisionId: revised.currentRevisionId });
    expect(Code(ApplyMissionRevision(revised, { nextRevision: replay, approvalId: APPROVAL }, HUMAN, At(70)))).toBe("APPROVAL_REVISION_MISMATCH");
    expect(revised.approvalConsumptions).toHaveLength(1);
  });
});

describe("Approval request documents", () => {
  function Open(mission: Mission, scopeDocument: CanonicalValue, scopeDigest: Digest) {
    return OpenApprovalRequest(
      mission,
      {
        requestId: AsApprovalRequestId("req-doc"),
        missionId: mission.missionId,
        revisionId: mission.currentRevisionId,
        requestedBy: COORDINATOR,
        actionKind: "mission_revision",
        scopeDigest,
        scopeDocument,
        targetRefs: ["rev-2"],
        rationale: "Narrow scope",
        blocking: true,
        singleUse: true,
        createdAtUtc: "2026-12-19T10:04:00.000Z",
        expiresAtUtc: null,
      },
      COORDINATOR,
      At(40),
    );
  }

  it("stores the exact content a decision covers, readable without the digest", () => {
    const mission = Launched();
    const policy = TighterPolicy(mission);
    const scope = RevisionApprovalScopeFor(Revision(mission, { policyId: policy.policyId }), policy);
    if (!scope.ok) throw new Error(scope.error.message);
    const opened = Apply(Open(mission, scope.value.scopeDocument, scope.value.scopeDigest));
    const stored = opened.approvalRequests["req-doc"]?.scopeDocument;
    expect(stored).toEqual(scope.value.scopeDocument);
    expect(stored).toMatchObject({
      revision: { objective: "Narrow the mission to the first task", requiredTaskIds: ["t1"], parentRevisionId: "rev-1" },
      policy: { policyId: "pol-2", tokenBudget: policy.tokenBudget },
    });
    expect(ValidateMissionConsistency(opened)).toEqual([]);
  });

  it("refuses a request whose document does not hash to its digest, or exceeds the size limit", () => {
    const mission = Launched();
    const policy = TighterPolicy(mission);
    const scope = RevisionApprovalScopeFor(Revision(mission, { policyId: policy.policyId }), policy);
    if (!scope.ok) throw new Error(scope.error.message);
    expect(Code(Open(mission, { revision: "only narrows the objective" }, scope.value.scopeDigest))).toBe("APPROVAL_DOCUMENT_MISMATCH");
    const oversized: CanonicalValue = { note: "x".repeat(MAX_APPROVAL_DOCUMENT_BYTES) };
    const serialized = Canonicalize(oversized);
    if (!serialized.ok) throw new Error(serialized.error.message);
    expect(Code(Open(mission, oversized, SHA256Hex(serialized.value)))).toBe("APPROVAL_DOCUMENT_TOO_LARGE");
  });
});
