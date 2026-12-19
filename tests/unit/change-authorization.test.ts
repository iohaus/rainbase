import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AsApprovalId,
  AsApprovalRequestId,
  AsApprovalRevocationId,
  AsChangeId,
  AuthorizeCodeChange,
  BeginCodeChangeExecution,
  ChangeApprovalScopeFor,
  ClassifySensitivePath,
  EvaluateChangeProposal,
  EvaluateRepositoryAction,
  OpenApprovalRequest,
  ProposeCodeChange,
  RecordHumanDecision,
  RevokeHumanDecision,
  SuspendMission,
  ValidateMissionConsistency,
  ValidatePolicy,
  type ChangeRecord,
  type Mission,
  type RemediationEnvelope,
} from "../../src/state/index.ts";
import {
  AGENT,
  Apply,
  CHANGE_ID,
  COORDINATOR,
  CreateRunningMissionWithFinding,
  HUMAN,
  LOW_RISK_ENVELOPE,
  MakePolicy,
  MakeProposal,
  NextClock,
  WORKER,
} from "../support/change-fixtures.ts";

function Propose(mission: Mission, overrides: Parameters<typeof MakeProposal>[0] = {}): Mission {
  return Apply(ProposeCodeChange(mission, MakeProposal(overrides), AGENT, NextClock()));
}

function StoredChange(mission: Mission, changeId = CHANGE_ID): ChangeRecord {
  const change = mission.changes[changeId];
  if (change === undefined) {
    throw new Error(`missing change ${changeId}`);
  }
  return change;
}

function GrantApproval(
  mission: Mission,
  change: ChangeRecord,
  suffix: string,
  options: { readonly decision?: "approved" | "rejected" | "deferred"; readonly expiresAtUtc?: string | null } = {},
): { readonly mission: Mission; readonly approvalId: ReturnType<typeof AsApprovalId> } {
  const target = ChangeApprovalScopeFor(change);
  const requestId = AsApprovalRequestId(`req-${suffix}`);
  const approvalId = AsApprovalId(`apr-${suffix}`);
  const requested = Apply(
    OpenApprovalRequest(
      mission,
      {
        requestId,
        missionId: mission.missionId,
        revisionId: mission.currentRevisionId,
        requestedBy: COORDINATOR,
        actionKind: target.actionKind,
        scopeDigest: target.scopeDigest,
        scopeDocument: target.scopeDocument,
        targetRefs: target.targetRefs,
        rationale: "Change is outside the pre-authorized envelope",
        blocking: true,
        singleUse: true,
        createdAtUtc: "2026-12-18T10:00:00.000Z",
        expiresAtUtc: null,
      },
      COORDINATOR,
      NextClock(),
    ),
  );
  const decided = Apply(
    RecordHumanDecision(
      requested,
      { approvalId, requestId, decision: options.decision ?? "approved", expiresAtUtc: options.expiresAtUtc ?? null },
      HUMAN,
      NextClock(),
    ),
  );
  return { mission: decided, approvalId };
}

function ReasonCodes(envelope: unknown, overrides: Parameters<typeof MakeProposal>[0]): readonly string[] {
  const decision = EvaluateChangeProposal(envelope, MakeProposal(overrides));
  return decision.kind === "approval_required" ? decision.reasons.map((reason) => reason.code) : [];
}

describe("Remediation envelope evaluation", () => {
  it("places a low-risk proposal inside the exact envelope", () => {
    const decision = EvaluateChangeProposal(LOW_RISK_ENVELOPE, MakeProposal());
    expect(decision.kind).toBe("within_envelope");
  });

  it("requires approval for paths outside the envelope, a disallowed class, declared risk and too many paths", () => {
    expect(ReasonCodes(LOW_RISK_ENVELOPE, { permittedPaths: ["src/other/x.ts"] })).toContain("PATH_OUTSIDE_ENVELOPE");
    expect(ReasonCodes(LOW_RISK_ENVELOPE, { permittedPaths: ["src/library.ts"] })).toContain("PATH_OUTSIDE_ENVELOPE");
    expect(ReasonCodes(LOW_RISK_ENVELOPE, { remediationClass: "security" })).toContain("REMEDIATION_CLASS_NOT_ALLOWED");
    expect(ReasonCodes(LOW_RISK_ENVELOPE, { declaredRisk: "requires_human_approval" })).toContain("DECLARED_RISK_NOT_LOW");
    expect(
      ReasonCodes(LOW_RISK_ENVELOPE, { permittedPaths: ["src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts", "src/lib/d.ts", "src/lib/e.ts"] }),
    ).toContain("TOO_MANY_PATHS");
    expect(ReasonCodes({ ...LOW_RISK_ENVELOPE, automaticCodingWorker: false }, {})).toContain("CODING_WORKER_NOT_AUTOMATIC");
  });

  it("routes dependency, build, CI, deployment, secret and access-control edits to a human even when the envelope covers the directory", () => {
    const broad: RemediationEnvelope = { ...LOW_RISK_ENVELOPE, permittedPaths: ["src", ".github", "deploy"], maxPermittedPaths: 8 };
    const sensitive = [
      "src/package.json",
      "src/tsconfig.build.json",
      ".github/workflows/ci.yml",
      "deploy/Dockerfile",
      "src/.env.production",
      "src/auth/login.ts",
      "src/session.ts",
      "src/keys/server.pem",
      "src/.gitattributes",
    ];
    for (const path of sensitive) {
      expect(ReasonCodes(broad, { permittedPaths: [path] }), path).toContain("SENSITIVE_PATH");
    }
    expect(ReasonCodes(broad, { permittedPaths: ["src/tokenizer.ts"] })).toEqual([]);
  });

  it("fails closed when the envelope is missing, malformed or tries to widen itself", () => {
    expect(ReasonCodes(null, {})).toEqual(["NO_REMEDIATION_ENVELOPE"]);
    expect(ReasonCodes(undefined, {})).toEqual(["NO_REMEDIATION_ENVELOPE"]);
    expect(ReasonCodes({ ...LOW_RISK_ENVELOPE, allowMerge: true }, {})).toEqual(["INVALID_REMEDIATION_ENVELOPE"]);
    expect(ReasonCodes({ ...LOW_RISK_ENVELOPE, permittedPaths: ["../outside"] }, {})).toEqual(["INVALID_REMEDIATION_ENVELOPE"]);
    expect(ReasonCodes({ ...LOW_RISK_ENVELOPE, permittedPaths: ["/etc"] }, {})).toEqual(["INVALID_REMEDIATION_ENVELOPE"]);
    expect(ReasonCodes({ ...LOW_RISK_ENVELOPE, permittedPaths: [] }, {})).toEqual(["INVALID_REMEDIATION_ENVELOPE"]);
    expect(ValidatePolicy({ ...MakePolicy(null), remediation: { ...LOW_RISK_ENVELOPE, permittedPaths: [".git/hooks"] } }).ok).toBe(false);
  });

  it("reserves merge and deploy for humans whatever the envelope says", () => {
    const crafted = { ...LOW_RISK_ENVELOPE, pullRequestPolicy: "automatic", allowMerge: true, allowDeploy: true };
    for (const envelope of [LOW_RISK_ENVELOPE, crafted, null]) {
      expect(EvaluateRepositoryAction(envelope, "merge_pull_request").kind).toBe("human_reserved");
      expect(EvaluateRepositoryAction(envelope, "deploy").kind).toBe("human_reserved");
    }
    expect(EvaluateRepositoryAction(LOW_RISK_ENVELOPE, "open_draft_pull_request").kind).toBe("automatic");
    expect(EvaluateRepositoryAction({ ...LOW_RISK_ENVELOPE, pullRequestPolicy: "approval_required" }, "mark_pull_request_ready").kind).toBe(
      "approval_required",
    );
    expect(EvaluateRepositoryAction(crafted, "push_candidate_branch").kind).toBe("approval_required");
  });

  it("gives the same decision for any order or repetition of the same paths", async () => {
    const pathArb = fc.constantFrom("src/lib/a.ts", "src/lib/b.ts", "src/other.ts", "src/lib/package.json", "src/auth/x.ts");
    await fc.assert(
      fc.property(fc.array(pathArb, { minLength: 1, maxLength: 6 }), (paths) => {
        const forward = EvaluateChangeProposal(LOW_RISK_ENVELOPE, MakeProposal({ permittedPaths: paths }));
        const reversed = EvaluateChangeProposal(LOW_RISK_ENVELOPE, MakeProposal({ permittedPaths: [...paths].reverse().concat(paths) }));
        expect(reversed).toEqual(forward);
      }),
    );
  });

  it("never auto-authorizes a path the classifier marks sensitive", async () => {
    const segment = fc.constantFrom("src", "lib", "auth", ".github", "deploy", "package.json", "Dockerfile", ".env", "util.ts", "x.pem");
    const broad: RemediationEnvelope = { ...LOW_RISK_ENVELOPE, permittedPaths: ["src", "lib", "auth", ".github", "deploy"], maxPermittedPaths: 64 };
    await fc.assert(
      fc.property(fc.array(segment, { minLength: 2, maxLength: 4 }), (segments) => {
        const path = segments.join("/");
        const decision = EvaluateChangeProposal(broad, MakeProposal({ permittedPaths: [path] }));
        if (ClassifySensitivePath(path).length > 0) {
          expect(decision.kind).toBe("approval_required");
        }
      }),
    );
  });
});

describe("Change proposal and authorization", () => {
  it("auto-authorizes inside the envelope as a recorded coordinator decision without consuming any approval", () => {
    const proposed = Propose(CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE));
    const stored = StoredChange(proposed);
    expect(stored.status).toBe("proposed");
    expect(stored.requiredChecks).toEqual(["build_and_tests", "sonarqube_quality_gate"]);

    const authorized = AuthorizeCodeChange(proposed, { changeId: CHANGE_ID, approvalId: null }, COORDINATOR, NextClock());
    expect(authorized.ok).toBe(true);
    if (!authorized.ok) return;
    const change = StoredChange(authorized.value.mission);
    expect(change.status).toBe("authorized");
    expect(change.authorization?.basis).toBe("policy_envelope");
    expect(authorized.value.event.kind).toBe("code_change_authorized");
    expect(authorized.value.event.actorRole).toBe("coordinator");
    expect(authorized.value.event.details["envelopeDigest"]).toMatch(/^[a-f0-9]{64}$/);
    expect(authorized.value.mission.approvalConsumptions).toHaveLength(0);
    expect(ValidateMissionConsistency(authorized.value.mission)).toEqual([]);
  });

  it("refuses authorization by an agent or a coding worker, even inside the envelope", () => {
    const proposed = Propose(CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE));
    for (const actor of [AGENT, WORKER, HUMAN]) {
      const attempt = AuthorizeCodeChange(proposed, { changeId: CHANGE_ID, approvalId: null }, actor, NextClock());
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) expect(attempt.error.code).toBe("ACTOR_ROLE_NOT_PERMITTED");
    }
    expect(ProposeCodeChange(CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE), MakeProposal(), WORKER, NextClock()).ok).toBe(false);
  });

  it("rejects proposals with traversal, absolute, .git or out-of-mission-scope paths and unconfirmed findings", () => {
    const mission = CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE);
    const cases: readonly [readonly string[], string][] = [
      [["src/../etc/passwd"], "NON_CANONICAL_REPOSITORY_PATH"],
      [["/etc/passwd"], "ABSOLUTE_REPOSITORY_PATH"],
      [["src/.git/config"], "GIT_DIRECTORY_PATH"],
      [["src\\lib\\x.ts"], "INVALID_REPOSITORY_PATH"],
      [["docs/readme.md"], "PATH_OUTSIDE_MISSION_WRITE_SCOPE"],
      [[], "EMPTY_PATH_SET"],
    ];
    for (const [paths, code] of cases) {
      const result = ProposeCodeChange(mission, MakeProposal({ permittedPaths: paths }), AGENT, NextClock());
      expect(result.ok, paths.join(",")).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(code);
    }
    const unknownFinding = ProposeCodeChange(mission, MakeProposal({ findingId: "f-missing" as never }), AGENT, NextClock());
    expect(unknownFinding.ok).toBe(false);
  });

  it("requires a human approval outside the envelope and does not let the agent's own risk label widen it", () => {
    const mission = CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE);
    for (const [index, overrides] of [
      { permittedPaths: ["src/other/x.ts"] },
      { permittedPaths: ["package.json"] },
      { permittedPaths: [".github/workflows/ci.yml"] },
      { permittedPaths: ["src/lib/auth/token.ts"] },
      { declaredRisk: "requires_human_approval" as const },
      { remediationClass: "security" as const },
    ].entries()) {
      const changeId = AsChangeId(`c-out-${String(index)}`);
      const proposed = Propose(mission, { ...overrides, changeId });
      const result = AuthorizeCodeChange(proposed, { changeId, approvalId: null }, COORDINATOR, NextClock());
      expect(result.ok, JSON.stringify(overrides)).toBe(false);
      if (!result.ok) {
        expect(result.error.category).toBe("authorization_violation");
        expect(result.error.code).toBe("APPROVAL_REQUIRED");
      }
    }
    const noEnvelope = Propose(CreateRunningMissionWithFinding(null));
    expect(AuthorizeCodeChange(noEnvelope, { changeId: CHANGE_ID, approvalId: null }, COORDINATOR, NextClock()).ok).toBe(false);
  });

  it("authorizes an out-of-envelope change with an exact-scope human approval and consumes it once", () => {
    const proposed = Propose(CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE), { permittedPaths: ["package.json"] });
    const granted = GrantApproval(proposed, StoredChange(proposed), "1");
    const authorized = Apply(AuthorizeCodeChange(granted.mission, { changeId: CHANGE_ID, approvalId: granted.approvalId }, COORDINATOR, NextClock()));
    const change = StoredChange(authorized);
    expect(change.authorization).toEqual({ basis: "human_approval", policyId: MakePolicy(null).policyId, approvalId: granted.approvalId });
    expect(authorized.approvalConsumptions.map((use) => use.approvalId)).toEqual([granted.approvalId]);
    expect(authorized.events.at(-1)?.approvalId).toBe(granted.approvalId);
    expect(AuthorizeCodeChange(authorized, { changeId: CHANGE_ID, approvalId: granted.approvalId }, COORDINATOR, NextClock()).ok).toBe(false);
  });

  it("rejects approval replay on another change, and rejected, deferred, expired or revoked approvals", () => {
    const base = CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE);
    const first = Propose(base, { permittedPaths: ["package.json"] });
    const granted = GrantApproval(first, StoredChange(first), "replay");
    const secondId = AsChangeId("c-2");
    const withSecond = Propose(granted.mission, { changeId: secondId, permittedPaths: ["package.json"] });
    const replay = AuthorizeCodeChange(withSecond, { changeId: secondId, approvalId: granted.approvalId }, COORDINATOR, NextClock());
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.code).toBe("APPROVAL_SCOPE_MISMATCH");

    for (const decision of ["rejected", "deferred"] as const) {
      const declined = GrantApproval(first, StoredChange(first), decision, { decision });
      const result = AuthorizeCodeChange(declined.mission, { changeId: CHANGE_ID, approvalId: declined.approvalId }, COORDINATOR, NextClock());
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("APPROVAL_NOT_GRANTED");
    }

    const expiring = GrantApproval(first, StoredChange(first), "expired", { expiresAtUtc: "2026-12-18T10:30:00.000Z" });
    const late = AuthorizeCodeChange(
      expiring.mission,
      { changeId: CHANGE_ID, approvalId: expiring.approvalId },
      COORDINATOR,
      NextClock("2026-12-18T11:00:00.000Z"),
    );
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("APPROVAL_EXPIRED");

    const revocable = GrantApproval(first, StoredChange(first), "revoked");
    const revoked = Apply(RevokeHumanDecision(revocable.mission, AsApprovalRevocationId("rev-1"), revocable.approvalId, "scope too wide", HUMAN, NextClock()));
    const afterRevoke = AuthorizeCodeChange(revoked, { changeId: CHANGE_ID, approvalId: revocable.approvalId }, COORDINATOR, NextClock());
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) expect(afterRevoke.error.code).toBe("APPROVAL_REVOKED");
  });

  it("detects a stored change whose scope was altered after the approval was requested", () => {
    const proposed = Propose(CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE), { permittedPaths: ["package.json"] });
    const granted = GrantApproval(proposed, StoredChange(proposed), "tamper");
    const tampered: Mission = {
      ...granted.mission,
      changes: { ...granted.mission.changes, [CHANGE_ID]: { ...StoredChange(granted.mission), permittedPaths: ["package.json", "src/lib/x.ts"] } },
    };
    const result = AuthorizeCodeChange(tampered, { changeId: CHANGE_ID, approvalId: granted.approvalId }, COORDINATOR, NextClock());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("CHANGE_SCOPE_DIGEST_MISMATCH");
  });

  it("does not start execution while the mission is suspended", () => {
    const authorized = Apply(
      AuthorizeCodeChange(Propose(CreateRunningMissionWithFinding(LOW_RISK_ENVELOPE)), { changeId: CHANGE_ID, approvalId: null }, COORDINATOR, NextClock()),
    );
    const paused = Apply(SuspendMission(authorized, "operator pause", HUMAN, NextClock()));
    const started = BeginCodeChangeExecution(paused, CHANGE_ID, COORDINATOR, NextClock());
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.code).toBe("MISSION_NOT_RUNNING");
    expect(BeginCodeChangeExecution(authorized, CHANGE_ID, COORDINATOR, NextClock()).ok).toBe(true);
  });
});
