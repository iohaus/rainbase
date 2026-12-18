import { describe, expect, it } from "vitest";
import { BuildChangeProposal, RemediationClassForIssueType, type ProposalBridgeInput } from "../../src/agents/index.ts";
import { EvaluateChangeProposal } from "../../src/state/index.ts";
import { BASE_COMMIT, CHANGE_ID, FINDING_ID, LOW_RISK_ENVELOPE, SNAPSHOT_ID } from "../support/change-fixtures.ts";

function Input(overrides: Partial<ProposalBridgeInput> = {}): ProposalBridgeInput {
  return {
    proposal: {
      schemaVersion: "1.0",
      baseCommit: BASE_COMMIT,
      issueKey: "AYx-issue-1",
      permittedPaths: ["src/lib/format.ts"],
      intendedEffect: "Remove the unused local variable",
      acceptanceChecks: ["npm test passes", "issue AYx-issue-1 no longer reported"],
      riskClass: "low_bounded",
      rationale: "Dead store",
    },
    proposalArtifactId: "x-proposal",
    review: {
      schemaVersion: "1.0",
      targetArtifactId: "x-proposal",
      verdict: "supported",
      challengedClaims: [],
      scopeViolations: [],
      missingEvidence: [],
      summary: "Proposal is within scope",
    },
    changeId: CHANGE_ID,
    findingId: FINDING_ID,
    snapshotId: SNAPSHOT_ID,
    snapshotCommit: BASE_COMMIT,
    sonarIssueKey: "AYx-issue-1",
    sonarIssueType: "CODE_SMELL",
    ...overrides,
  };
}

describe("Remediation proposal to change proposal", () => {
  it("builds a change proposal only from an independently supported proposal for the same snapshot and issue", () => {
    const built = BuildChangeProposal(Input());
    expect(built.ok && built.value).toMatchObject({ remediationClass: "maintainability", declaredRisk: "low_bounded", requiredChecks: [] });
    expect(built.ok && built.value.acceptanceCriteria).toBe("- npm test passes\n- issue AYx-issue-1 no longer reported");
  });

  it("refuses challenged, mis-targeted or scope-violating reviews and mismatched base or issue", () => {
    const base = Input();
    const cases: readonly [Partial<ProposalBridgeInput>, string][] = [
      [{ review: { ...base.review, verdict: "challenged" } }, "PROPOSAL_NOT_INDEPENDENTLY_SUPPORTED"],
      [{ review: { ...base.review, verdict: "insufficient_evidence" } }, "PROPOSAL_NOT_INDEPENDENTLY_SUPPORTED"],
      [{ review: { ...base.review, targetArtifactId: "x-other" } }, "PROPOSAL_NOT_INDEPENDENTLY_SUPPORTED"],
      [{ review: { ...base.review, scopeViolations: ["touches package.json"] } }, "PROPOSAL_NOT_INDEPENDENTLY_SUPPORTED"],
      [{ snapshotCommit: "b".repeat(40) }, "PROPOSAL_BASE_MISMATCH"],
      [{ sonarIssueKey: "AYx-issue-2" }, "PROPOSAL_ISSUE_MISMATCH"],
      [{ sonarIssueType: null }, "UNCLASSIFIED_ISSUE_TYPE"],
    ];
    for (const [overrides, code] of cases) {
      const result = BuildChangeProposal(Input(overrides));
      expect(!result.ok && result.error.code, code).toBe(code);
    }
  });

  it("derives the remediation class from the SonarQube issue type, not from the agent", () => {
    expect(RemediationClassForIssueType("BUG").ok && RemediationClassForIssueType("BUG")).toMatchObject({ value: "reliability" });
    expect(RemediationClassForIssueType("VULNERABILITY")).toMatchObject({ ok: true, value: "security" });
    expect(RemediationClassForIssueType("UNKNOWN").ok).toBe(false);
    const security = BuildChangeProposal(Input({ sonarIssueType: "VULNERABILITY" }));
    if (!security.ok) throw new Error(security.error.message);
    expect(EvaluateChangeProposal(LOW_RISK_ENVELOPE, security.value).kind).toBe("approval_required");
  });

  it("keeps an agent's low-risk label from carrying a sensitive path past the envelope", () => {
    const built = BuildChangeProposal(Input({ proposal: { ...Input().proposal, permittedPaths: ["src/lib/package.json"] } }));
    if (!built.ok) throw new Error(built.error.message);
    expect(EvaluateChangeProposal({ ...LOW_RISK_ENVELOPE, permittedPaths: ["src"] }, built.value).kind).toBe("approval_required");
  });
});
