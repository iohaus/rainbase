import {
  Err,
  MakeError,
  Ok,
  type ChangeId,
  type ChangeProposal,
  type DeclaredRisk,
  type FindingId,
  type RemediationClass,
  type Result,
  type SnapshotId,
} from "../state/index.ts";
import type { RemediationProposal, ReviewReport } from "./crew-contracts.ts";

export interface ProposalBridgeInput {
  readonly proposal: RemediationProposal;
  readonly proposalArtifactId: string;
  readonly review: ReviewReport;
  readonly changeId: ChangeId;
  readonly findingId: FindingId;
  readonly snapshotId: SnapshotId;
  readonly snapshotCommit: string;
  readonly sonarIssueKey: string;
  readonly sonarIssueType: string | null;
}

const ISSUE_TYPE_CLASSES: Readonly<Record<string, RemediationClass>> = {
  CODE_SMELL: "maintainability",
  BUG: "reliability",
  VULNERABILITY: "security",
  SECURITY_HOTSPOT: "security",
};

const RISK_LEVELS: Readonly<Record<RemediationProposal["riskClass"], DeclaredRisk>> = {
  low_bounded: "low_bounded",
  requires_human_approval: "requires_human_approval",
};

export function RemediationClassForIssueType(issueType: string | null): Result<RemediationClass> {
  const remediationClass = issueType === null ? undefined : ISSUE_TYPE_CLASSES[issueType];
  if (remediationClass === undefined) {
    return Err(
      MakeError("domain_outcome", "UNCLASSIFIED_ISSUE_TYPE", "The SonarQube issue type does not map to a remediation class", {
        issueType,
      }),
    );
  }
  return Ok(remediationClass);
}

export function BuildChangeProposal(input: ProposalBridgeInput): Result<ChangeProposal> {
  const { proposal, review } = input;
  if (
    review.verdict !== "supported" ||
    review.targetArtifactId !== input.proposalArtifactId ||
    review.scopeViolations.length > 0 ||
    review.missingEvidence.length > 0
  ) {
    return Err(
      MakeError("domain_outcome", "PROPOSAL_NOT_INDEPENDENTLY_SUPPORTED", "The independent review did not support this exact proposal", {
        verdict: review.verdict,
        scopeViolations: review.scopeViolations,
        missingEvidence: review.missingEvidence,
      }),
    );
  }
  if (proposal.baseCommit !== input.snapshotCommit) {
    return Err(MakeError("integrity_failure", "PROPOSAL_BASE_MISMATCH", "Proposal base commit differs from the finding's snapshot"));
  }
  if (proposal.issueKey !== input.sonarIssueKey) {
    return Err(MakeError("integrity_failure", "PROPOSAL_ISSUE_MISMATCH", "Proposal targets a different SonarQube issue"));
  }
  const remediationClass = RemediationClassForIssueType(input.sonarIssueType);
  if (!remediationClass.ok) {
    return remediationClass;
  }
  return Ok({
    changeId: input.changeId,
    findingId: input.findingId,
    snapshotId: input.snapshotId,
    permittedPaths: proposal.permittedPaths,
    intendedEffect: proposal.intendedEffect,
    acceptanceCriteria: proposal.acceptanceChecks.map((check) => `- ${check}`).join("\n"),
    requiredChecks: [],
    remediationClass: remediationClass.value,
    declaredRisk: RISK_LEVELS[proposal.riskClass],
  });
}
