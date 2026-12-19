import { describe, expect, it } from "vitest";
import {
  AbandonCodeChange,
  AsArtifactId,
  AsChangeId,
  AsSnapshotId,
  CancelMission,
  EvaluateReviewEligibility,
  AuthorizeCodeChange,
  BeginCodeChangeExecution,
  MarkChangeReviewReady,
  ProposeCodeChange,
  RecordCandidateCommit,
  RecordChangeCheckResult,
  RejectCodeChange,
  SHA256Hex,
  ValidateMissionConsistency,
  type ArtifactId,
  type CandidateCommit,
  type CheckResultInput,
  type Mission,
  type RemediationEnvelope,
} from "../../src/state/index.ts";
import {
  AGENT,
  AddDurableArtifact,
  Apply,
  BASE_COMMIT,
  CHANGE_ID,
  COORDINATOR,
  CreateRunningMissionWithFinding,
  HUMAN,
  LOW_RISK_ENVELOPE,
  MakeProposal,
  NextClock,
} from "../support/change-fixtures.ts";

const CANDIDATE = "c".repeat(40);
const OTHER_CANDIDATE = "d".repeat(40);
const BROAD_ENVELOPE: RemediationEnvelope = { ...LOW_RISK_ENVELOPE, permittedPaths: ["src"], maxPermittedPaths: 8 };

function ExecutingMission(permittedPaths: readonly string[] = ["src/lib"], envelope: RemediationEnvelope = LOW_RISK_ENVELOPE): Mission {
  let mission = CreateRunningMissionWithFinding(envelope);
  mission = Apply(ProposeCodeChange(mission, MakeProposal({ permittedPaths }), AGENT, NextClock()));
  mission = Apply(AuthorizeCodeChange(mission, { changeId: CHANGE_ID, approvalId: null }, COORDINATOR, NextClock()));
  return Apply(BeginCodeChangeExecution(mission, CHANGE_ID, COORDINATOR, NextClock()));
}

function WithDiff(mission: Mission, content = "diff --git a/src/lib/format.ts"): { readonly mission: Mission; readonly candidate: CandidateCommit } {
  const diff = AddDurableArtifact(mission, `x-diff-${String(mission.events.length)}`, content);
  return {
    mission: diff.mission,
    candidate: {
      commit: CANDIDATE,
      baseCommit: BASE_COMMIT,
      changedPaths: [{ path: "src/lib/format.ts", kind: "modified" }],
      diffDigest: diff.digest,
      diffArtifactId: diff.artifactId,
    },
  };
}

function ValidatingMission(): Mission {
  const { mission, candidate } = WithDiff(ExecutingMission());
  return Apply(RecordCandidateCommit(mission, CHANGE_ID, candidate, COORDINATOR, NextClock()));
}

function Check(mission: Mission, kind: CheckResultInput["kind"], outcome: CheckResultInput["outcome"], commit = CANDIDATE): { readonly mission: Mission; readonly result: ReturnType<typeof RecordChangeCheckResult> } {
  const evidence = AddDurableArtifact(mission, `x-${kind}-${String(mission.events.length)}`, `${kind} ${outcome}`);
  const result = RecordChangeCheckResult(
    evidence.mission,
    CHANGE_ID,
    { kind, candidateCommit: commit, outcome, evidenceArtifactIds: [evidence.artifactId], summary: `${kind} ${outcome}` },
    COORDINATOR,
    NextClock(),
  );
  return { mission: result.ok ? result.value.mission : evidence.mission, result };
}

function ErrorCode(result: { readonly ok: boolean; readonly error?: { readonly code: string } }): string | undefined {
  return result.ok ? undefined : result.error?.code;
}

describe("Candidate commit recording", () => {
  it("binds the candidate to the snapshot base and a durable diff artifact", () => {
    const mission = ValidatingMission();
    const change = mission.changes[CHANGE_ID];
    expect(change?.status).toBe("validating");
    expect(change?.candidate?.commit).toBe(CANDIDATE);
    expect(ValidateMissionConsistency(mission)).toEqual([]);
  });

  it("rejects base drift, paths outside scope, sensitive files and deletions under policy-only authorization, and unverified diffs", () => {
    const { mission, candidate } = WithDiff(ExecutingMission());
    const record = (overrides: Partial<CandidateCommit>): string | undefined =>
      ErrorCode(RecordCandidateCommit(mission, CHANGE_ID, { ...candidate, ...overrides }, COORDINATOR, NextClock()));
    expect(record({ baseCommit: "e".repeat(40) })).toBe("BASE_COMMIT_MISMATCH");
    expect(record({ commit: BASE_COMMIT })).toBe("EMPTY_CANDIDATE");
    expect(record({ commit: "HEAD" })).toBe("INVALID_COMMIT_SHA");
    expect(record({ changedPaths: [] })).toBe("EMPTY_CANDIDATE");
    expect(record({ changedPaths: [{ path: "src/other.ts", kind: "modified" }] })).toBe("PATH_OUTSIDE_PERMITTED_PATHS");
    expect(record({ changedPaths: [{ path: "src/lib/../x.ts", kind: "modified" }] })).toBe("NON_CANONICAL_CHANGED_PATH");
    expect(record({ changedPaths: [{ path: "src/lib/format.ts", kind: "deleted" }] })).toBe("DELETION_REQUIRES_APPROVAL");
    expect(record({ diffDigest: SHA256Hex("other bytes") })).toBe("DIFF_DIGEST_MISMATCH");
    expect(record({ diffArtifactId: AsArtifactId("x-missing") })).toBe("DIFF_ARTIFACT_NOT_DURABLE");

    const broad = WithDiff(ExecutingMission(["src"], BROAD_ENVELOPE));
    const sensitive = RecordCandidateCommit(broad.mission, CHANGE_ID, { ...broad.candidate, changedPaths: [{ path: "src/auth/session.ts", kind: "modified" }] }, COORDINATOR, NextClock());
    expect(ErrorCode(sensitive)).toBe("SENSITIVE_PATH_REQUIRES_APPROVAL");
  });

  it("refuses a candidate before execution starts and from non-coordinator actors", () => {
    let mission = CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE);
    mission = Apply(ProposeCodeChange(mission, MakeProposal(), AGENT, NextClock()));
    mission = Apply(AuthorizeCodeChange(mission, { changeId: CHANGE_ID, approvalId: null }, COORDINATOR, NextClock()));
    const early = WithDiff(mission);
    expect(ErrorCode(RecordCandidateCommit(early.mission, CHANGE_ID, early.candidate, COORDINATOR, NextClock()))).toBe("INVALID_CHANGE_TRANSITION");
    const executing = WithDiff(ExecutingMission());
    expect(ErrorCode(RecordCandidateCommit(executing.mission, CHANGE_ID, executing.candidate, AGENT, NextClock()))).toBe("ACTOR_ROLE_NOT_PERMITTED");
  });
});

describe("Review eligibility", () => {
  it("becomes review-ready only when every required check passed for the exact candidate commit", () => {
    let mission = ValidatingMission();
    expect(ErrorCode(MarkChangeReviewReady(mission, CHANGE_ID, COORDINATOR, NextClock()))).toBe("REVIEW_GATES_UNMET");
    mission = Check(mission, "build_and_tests", "pass").mission;
    expect(ErrorCode(MarkChangeReviewReady(mission, CHANGE_ID, COORDINATOR, NextClock()))).toBe("REVIEW_GATES_UNMET");
    mission = Check(mission, "sonarqube_quality_gate", "unknown").mission;
    const blocked = MarkChangeReviewReady(mission, CHANGE_ID, COORDINATOR, NextClock());
    expect(!blocked.ok && blocked.error.details?.["unmet"]).toEqual(["sonarqube_quality_gate:unknown"]);
    expect(mission.changes[CHANGE_ID]?.status).toBe("validating");
    mission = Check(mission, "sonarqube_quality_gate", "pass").mission;
    const ready = MarkChangeReviewReady(mission, CHANGE_ID, COORDINATOR, NextClock());
    expect(ready.ok).toBe(true);
    if (!ready.ok) return;
    expect(ready.value.mission.changes[CHANGE_ID]?.status).toBe("review_ready");
    expect(ready.value.event.inputArtifactIds).toHaveLength(2);
    expect(ValidateMissionConsistency(ready.value.mission)).toEqual([]);
  });

  it("lets a later failing result override an earlier pass", () => {
    let mission = ValidatingMission();
    mission = Check(mission, "build_and_tests", "pass").mission;
    mission = Check(mission, "sonarqube_quality_gate", "pass").mission;
    mission = Check(mission, "build_and_tests", "fail").mission;
    expect(ErrorCode(MarkChangeReviewReady(mission, CHANGE_ID, COORDINATOR, NextClock()))).toBe("REVIEW_GATES_UNMET");
  });

  it("rejects check results for another commit, undeclared checks and non-durable evidence", () => {
    const mission = ValidatingMission();
    expect(ErrorCode(Check(mission, "build_and_tests", "pass", OTHER_CANDIDATE).result)).toBe("CHECK_COMMIT_MISMATCH");
    expect(ErrorCode(Check(mission, "formal_recheck", "pass").result)).toBe("CHECK_NOT_REQUIRED");
    const missing: ArtifactId = AsArtifactId("x-not-there");
    const ghost = RecordChangeCheckResult(
      mission,
      CHANGE_ID,
      { kind: "build_and_tests", candidateCommit: CANDIDATE, outcome: "pass", evidenceArtifactIds: [missing], summary: "claimed pass" },
      COORDINATOR,
      NextClock(),
    );
    expect(ErrorCode(ghost)).toBe("CHECK_EVIDENCE_NOT_DURABLE");
    const noEvidence = RecordChangeCheckResult(
      mission,
      CHANGE_ID,
      { kind: "build_and_tests", candidateCommit: CANDIDATE, outcome: "pass", evidenceArtifactIds: [], summary: "claimed pass" },
      COORDINATOR,
      NextClock(),
    );
    expect(ErrorCode(noEvidence)).toBe("INVALID_CHECK_EVIDENCE");
  });

  it("flags a review-ready change that lacks passing evidence as a consistency violation", () => {
    const mission = ValidatingMission();
    const change = mission.changes[CHANGE_ID];
    if (change === undefined) throw new Error("missing change");
    const forged: Mission = { ...mission, changes: { ...mission.changes, [CHANGE_ID]: { ...change, status: "review_ready" } } };
    expect(ValidateMissionConsistency(forged).map((violation) => violation.rule)).toContain("change_review_gates_unmet");
  });

  it("closes changes only through explicit reject or abandon, and never from a terminal state", () => {
    const mission = ValidatingMission();
    const rejected = Apply(RejectCodeChange(mission, CHANGE_ID, "tests failed for the candidate", COORDINATOR, NextClock()));
    expect(rejected.changes[CHANGE_ID]?.closingReason).toBe("tests failed for the candidate");
    expect(ErrorCode(AbandonCodeChange(rejected, CHANGE_ID, "again", HUMAN, NextClock()))).toBe("INVALID_CHANGE_TRANSITION");
    expect(ErrorCode(RejectCodeChange(mission, CHANGE_ID, "agent says no", AGENT, NextClock()))).toBe("ACTOR_ROLE_NOT_PERMITTED");
    expect(Apply(AbandonCodeChange(mission, CHANGE_ID, "operator withdrew", HUMAN, NextClock())).changes[CHANGE_ID]?.status).toBe("abandoned");
  });
});

describe("Change operations under hostile or stale input", () => {
  it("refuses every change transition on a finished mission and on an unknown change", () => {
    const validating = ValidatingMission();
    const cancelled = Apply(CancelMission(validating, "operator withdrew the mission", HUMAN, NextClock()));
    const unknown = AsChangeId("c-ghost");
    expect(ErrorCode(ProposeCodeChange(cancelled, MakeProposal({ changeId: AsChangeId("c-new") }), AGENT, NextClock()))).toBe("MISSION_FINISHED");
    expect(ErrorCode(AuthorizeCodeChange(cancelled, { changeId: CHANGE_ID, approvalId: null }, COORDINATOR, NextClock()))).toBe("MISSION_FINISHED");
    expect(ErrorCode(Check(cancelled, "build_and_tests", "pass").result)).toBe("MISSION_FINISHED");
    expect(ErrorCode(MarkChangeReviewReady(cancelled, CHANGE_ID, COORDINATOR, NextClock()))).toBe("MISSION_FINISHED");
    for (const result of [
      AuthorizeCodeChange(validating, { changeId: unknown, approvalId: null }, COORDINATOR, NextClock()),
      BeginCodeChangeExecution(validating, unknown, COORDINATOR, NextClock()),
      MarkChangeReviewReady(validating, unknown, COORDINATOR, NextClock()),
      RejectCodeChange(validating, unknown, "no such change", COORDINATOR, NextClock()),
      AbandonCodeChange(validating, unknown, "no such change", HUMAN, NextClock()),
    ]) {
      expect(ErrorCode(result)).toBe("UNKNOWN_CHANGE");
    }
    expect(ErrorCode(Check(ValidatingMission(), "build_and_tests", "pass").result)).toBeUndefined();
  });

  it("refuses proposals carrying values outside the closed sets, duplicate ids or a mismatched snapshot", () => {
    const mission = CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE);
    const propose = (overrides: Parameters<typeof MakeProposal>[0]) => ErrorCode(ProposeCodeChange(mission, MakeProposal(overrides), AGENT, NextClock()));
    expect(propose({ remediationClass: "rewrite-everything" as never })).toBe("UNKNOWN_REMEDIATION_CLASS");
    expect(propose({ declaredRisk: "trust-me" as never })).toBe("UNKNOWN_DECLARED_RISK");
    expect(propose({ requiredChecks: ["skip_all_checks" as never] })).toBe("UNKNOWN_CHECK_KIND");
    expect(propose({ intendedEffect: "   " })).toBe("INVALID_CHANGE_TEXT");
    expect(propose({ acceptanceCriteria: "x".repeat(8_193) })).toBe("INVALID_CHANGE_TEXT");
    expect(propose({ snapshotId: AsSnapshotId("snap-other") })).toBe("CHANGE_SNAPSHOT_MISMATCH");
    const proposed = Apply(ProposeCodeChange(mission, MakeProposal(), AGENT, NextClock()));
    expect(ErrorCode(ProposeCodeChange(proposed, MakeProposal(), AGENT, NextClock()))).toBe("DUPLICATE_CHANGE_ID");
    expect(ErrorCode(BeginCodeChangeExecution(proposed, CHANGE_ID, COORDINATOR, NextClock()))).toBe("INVALID_CHANGE_TRANSITION");
  });

  it("refuses malformed candidate path lists before recording a candidate", () => {
    const { mission, candidate } = WithDiff(ExecutingMission());
    const record = (changedPaths: CandidateCommit["changedPaths"]) => ErrorCode(RecordCandidateCommit(mission, CHANGE_ID, { ...candidate, changedPaths }, COORDINATOR, NextClock()));
    expect(record([{ path: "src/lib/format.ts", kind: "modified" }, { path: "src/lib/format.ts", kind: "added" }])).toBe("DUPLICATE_CHANGED_PATH");
    expect(record([{ path: "src/lib/format.ts", kind: "renamed" as never }])).toBe("UNKNOWN_CHANGE_KIND");
    expect(record(Array.from({ length: 513 }, (_value, index) => ({ path: `src/lib/f${String(index)}.ts`, kind: "modified" as const })))).toBe("TOO_MANY_CHANGED_PATHS");
    const foreign = AddDurableArtifact(mission, "x-foreign-diff", "diff");
    const relabelled: Mission = {
      ...foreign.mission,
      artifacts: { ...foreign.mission.artifacts, "x-foreign-diff": { ...(foreign.mission.artifacts["x-foreign-diff"] ?? Missing()), snapshotId: AsSnapshotId("snap-other") } },
    };
    expect(ErrorCode(RecordCandidateCommit(relabelled, CHANGE_ID, { ...candidate, diffArtifactId: foreign.artifactId, diffDigest: foreign.digest }, COORDINATOR, NextClock()))).toBe(
      "DIFF_SNAPSHOT_MISMATCH",
    );
    expect(ErrorCode(RecordChangeCheckResult(mission, CHANGE_ID, { kind: "build_and_tests", candidateCommit: CANDIDATE, outcome: "pass", evidenceArtifactIds: [], summary: "x" }, COORDINATOR, NextClock()))).toBe(
      "INVALID_CHANGE_TRANSITION",
    );
  });

  it("refuses unknown check outcomes, evidence from another snapshot and unbounded result histories", () => {
    const mission = ValidatingMission();
    const evidence = AddDurableArtifact(mission, "x-ev", "evidence");
    const record = (target: Mission, outcome: string, artifactId: ArtifactId = evidence.artifactId) =>
      ErrorCode(RecordChangeCheckResult(target, CHANGE_ID, { kind: "build_and_tests", candidateCommit: CANDIDATE, outcome: outcome as never, evidenceArtifactIds: [artifactId], summary: "checked" }, COORDINATOR, NextClock()));
    expect(record(evidence.mission, "maybe")).toBe("UNKNOWN_CHECK_OUTCOME");
    const relabelled: Mission = {
      ...evidence.mission,
      artifacts: { ...evidence.mission.artifacts, "x-ev": { ...(evidence.mission.artifacts["x-ev"] ?? Missing()), snapshotId: AsSnapshotId("snap-other") } },
    };
    expect(record(relabelled, "pass")).toBe("CHECK_EVIDENCE_SNAPSHOT_MISMATCH");
    const change = evidence.mission.changes[CHANGE_ID] ?? Missing();
    const full: Mission = {
      ...evidence.mission,
      changes: {
        ...evidence.mission.changes,
        [CHANGE_ID]: {
          ...change,
          checkResults: Array.from({ length: 256 }, () => ({
            kind: "build_and_tests" as const,
            candidateCommit: CANDIDATE,
            outcome: "unknown" as const,
            evidenceArtifactIds: [evidence.artifactId],
            summary: "inconclusive",
            recordedAtUtc: "2026-12-19T10:00:00.000Z",
          })),
        },
      },
    };
    expect(record(full, "pass")).toBe("TOO_MANY_CHECK_RESULTS");
  });

  it("explains which review gates are unmet for a change with no authorization or candidate", () => {
    const mission = ValidatingMission();
    const change = mission.changes[CHANGE_ID] ?? Missing();
    const bare = { ...change, authorization: null, candidate: null };
    const verdict = EvaluateReviewEligibility(mission, bare);
    expect(!verdict.ok && verdict.error.details?.["unmet"]).toEqual(["authorization", "candidate_commit"]);
    const broken: Mission = { ...mission, changes: { ...mission.changes, [CHANGE_ID]: { ...change, candidate: null } } };
    expect(ErrorCode(Check(broken, "build_and_tests", "pass").result)).toBe("VALIDATING_WITHOUT_CANDIDATE");
  });
});

function Missing(): never {
  throw new Error("fixture record missing");
}
