import { CheckApprovalValidity } from "./approval-ops.ts";
import { ComputeScopeDigest, type CanonicalValue } from "./canonical.ts";
import type { ClockReading } from "./clock.ts";
import { AppendMissionEvent, BuildMissionEvent, type MissionChange } from "./event-builder.ts";
import { AsApprovalUseId, type ApprovalId, type ArtifactId, type ChangeId, type Digest, type EventId, type FindingId, type SnapshotId } from "./ids.ts";
import { ActivePolicy, IsMissionFinished } from "./queries.ts";
import {
  CHANGE_CHECK_KINDS,
  ClassifySensitivePath,
  DECLARED_RISKS,
  EvaluateChangeProposal,
  IsPathWithinAny,
  MANDATORY_CHANGE_CHECKS,
  ParseRepositoryPath,
  ParseRepositoryPathSet,
  REMEDIATION_CLASSES,
  type ChangeCheckKind,
  type DeclaredRisk,
  type RemediationClass,
} from "./remediation-policy.ts";
import { Err, MakeError, Ok, type RainbaseError, type Result } from "./result.ts";
import {
  CHANGED_PATH_KINDS,
  CHECK_OUTCOMES,
  type Actor,
  type ActorRole,
  type ApprovalConsumption,
  type CandidateCommit,
  type ChangeAuthorization,
  type ChangeCheckResult,
  type ChangedPath,
  type ChangeRecord,
  type ChangeStatus,
  type Mission,
  type RunPolicy,
} from "./types.ts";

export const CHANGE_AUTHORIZATION_ACTION = "change_authorization";

const FULL_COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const MAX_CHANGE_TEXT_LENGTH = 8_192;
const MAX_CHANGED_PATHS = 512;
const MAX_CHECK_RESULTS = 256;
const MAX_EVIDENCE_PER_CHECK = 32;

const PROPOSER_ROLES: ReadonlySet<ActorRole> = new Set(["coordinator", "agent", "human"]);
const CLOSER_ROLES: ReadonlySet<ActorRole> = new Set(["coordinator", "human"]);
const REJECTABLE_STATUSES: ReadonlySet<ChangeStatus> = new Set(["proposed", "authorized", "executing", "validating"]);
const ABANDONABLE_STATUSES: ReadonlySet<ChangeStatus> = new Set(["proposed", "authorized", "executing", "validating", "review_ready"]);

export interface ChangeProposal {
  readonly changeId: ChangeId;
  readonly findingId: FindingId;
  readonly snapshotId: SnapshotId;
  readonly permittedPaths: readonly string[];
  readonly intendedEffect: string;
  readonly acceptanceCriteria: string;
  readonly requiredChecks: readonly ChangeCheckKind[];
  readonly remediationClass: RemediationClass;
  readonly declaredRisk: DeclaredRisk;
}

export interface ChangeApprovalTarget {
  readonly actionKind: string;
  readonly scopeDigest: Digest;
  readonly targetRefs: readonly string[];
}

export interface AuthorizeCodeChangeInput {
  readonly changeId: ChangeId;
  readonly approvalId: ApprovalId | null;
}

export type CheckResultInput = Omit<ChangeCheckResult, "recordedAtUtc">;

interface ChangeScopeFields {
  readonly changeId: ChangeId;
  readonly createdInRevision: string;
  readonly findingId: FindingId;
  readonly snapshotId: SnapshotId;
  readonly permittedPaths: readonly string[];
  readonly intendedEffect: string;
  readonly acceptanceCriteria: string;
  readonly requiredChecks: readonly ChangeCheckKind[];
  readonly remediationClass: RemediationClass;
  readonly declaredRisk: DeclaredRisk;
}

export function ComputeChangeScopeDigest(change: ChangeScopeFields): Result<Digest> {
  const canonical: CanonicalValue = {
    acceptanceCriteria: change.acceptanceCriteria,
    changeId: change.changeId,
    createdInRevision: change.createdInRevision,
    declaredRisk: change.declaredRisk,
    findingId: change.findingId,
    intendedEffect: change.intendedEffect,
    permittedPaths: [...change.permittedPaths],
    remediationClass: change.remediationClass,
    requiredChecks: [...change.requiredChecks],
    snapshotId: change.snapshotId,
  };
  return ComputeScopeDigest(canonical);
}

export function ChangeApprovalTargetFor(change: ChangeRecord): ChangeApprovalTarget {
  return {
    actionKind: CHANGE_AUTHORIZATION_ACTION,
    scopeDigest: change.scopeDigest,
    targetRefs: [change.changeId],
  };
}

function RequireRole(actor: Actor, roles: ReadonlySet<ActorRole>, operation: string): Result<void> {
  if (!roles.has(actor.role)) {
    return Err(
      MakeError("authorization_violation", "ACTOR_ROLE_NOT_PERMITTED", `Actor role ${actor.role} cannot ${operation}`, {
        actorId: actor.actorId,
        role: actor.role,
      }),
    );
  }
  return Ok(undefined);
}

function ValidateChangeText(value: string, field: string): Result<void> {
  if (value.trim().length === 0 || value.length > MAX_CHANGE_TEXT_LENGTH) {
    return Err(
      MakeError("invalid_input", "INVALID_CHANGE_TEXT", `${field} must be non-empty and at most ${String(MAX_CHANGE_TEXT_LENGTH)} characters`),
    );
  }
  return Ok(undefined);
}

function NormalizeRequiredChecks(declared: readonly ChangeCheckKind[]): Result<readonly ChangeCheckKind[]> {
  const known: ReadonlySet<string> = new Set(CHANGE_CHECK_KINDS);
  for (const kind of declared) {
    if (!known.has(kind)) {
      return Err(MakeError("invalid_input", "UNKNOWN_CHECK_KIND", `Unknown required check ${kind}`));
    }
  }
  const union = new Set<ChangeCheckKind>([...MANDATORY_CHANGE_CHECKS, ...declared]);
  return Ok(CHANGE_CHECK_KINDS.filter((kind) => union.has(kind)));
}

function CheckWithinWriteScope(policy: RunPolicy, permittedPaths: readonly string[]): Result<void> {
  const scopes: string[] = [];
  for (const raw of policy.writeScope) {
    const parsed = ParseRepositoryPath(raw);
    if (parsed.ok) {
      scopes.push(parsed.value);
    }
  }
  const outside = permittedPaths.filter((path) => !IsPathWithinAny(path, scopes));
  if (outside.length > 0) {
    return Err(
      MakeError(
        "authorization_violation",
        "PATH_OUTSIDE_MISSION_WRITE_SCOPE",
        "Change paths exceed the mission write scope; widening it requires a scope revision",
        { paths: outside },
      ),
    );
  }
  return Ok(undefined);
}

function LoadChange(mission: Mission, changeId: ChangeId): Result<ChangeRecord> {
  const change = mission.changes[changeId];
  if (change === undefined) {
    return Err(MakeError("invalid_input", "UNKNOWN_CHANGE", `Change ${changeId} does not exist`));
  }
  return Ok(change);
}

function RequireStatus(change: ChangeRecord, expected: ChangeStatus): Result<void> {
  if (change.status !== expected) {
    return Err(
      MakeError("domain_outcome", "INVALID_CHANGE_TRANSITION", `Change ${change.changeId} is ${change.status}, expected ${expected}`),
    );
  }
  return Ok(undefined);
}

function RequireOpenMission(mission: Mission): Result<RunPolicy> {
  if (IsMissionFinished(mission)) {
    return Err(MakeError("domain_outcome", "MISSION_FINISHED", `Mission is ${mission.status}`));
  }
  const policy = ActivePolicy(mission);
  if (policy === undefined) {
    return Err(MakeError("invariant_violation", "MISSING_POLICY", "Mission policy is missing"));
  }
  return Ok(policy);
}

function CommitChangeUpdate(
  mission: Mission,
  updated: ChangeRecord,
  previousStatus: ChangeStatus | null,
  actor: Actor,
  clock: ClockReading,
  kind: string,
  extra: {
    readonly approvalId?: ApprovalId | null;
    readonly causationId?: EventId | null;
    readonly inputArtifactIds?: readonly ArtifactId[];
    readonly outputArtifactIds?: readonly ArtifactId[];
    readonly details?: Readonly<Record<string, unknown>>;
  },
): Result<MissionChange> {
  const nextMission: Mission = {
    ...mission,
    changes: { ...mission.changes, [updated.changeId]: updated },
  };
  const event = BuildMissionEvent(nextMission, actor, clock, {
    kind,
    causationId: extra.causationId ?? null,
    approvalId: extra.approvalId ?? null,
    inputArtifactIds: extra.inputArtifactIds ?? [],
    outputArtifactIds: extra.outputArtifactIds ?? [],
    previousStatus,
    nextStatus: updated.status,
    details: { changeId: updated.changeId, ...(extra.details ?? {}) },
  });
  if (!event.ok) {
    return event;
  }
  return Ok(AppendMissionEvent(nextMission, event.value));
}

export function ProposeCodeChange(
  mission: Mission,
  proposal: ChangeProposal,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, PROPOSER_ROLES, "propose a code change");
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const policy = RequireOpenMission(mission);
  if (!policy.ok) {
    return policy;
  }
  if (mission.changes[proposal.changeId] !== undefined) {
    return Err(MakeError("invalid_input", "DUPLICATE_CHANGE_ID", `Change ${proposal.changeId} already exists`));
  }
  const finding = mission.findings[proposal.findingId];
  if (finding?.status !== "confirmed") {
    return Err(MakeError("domain_outcome", "FINDING_NOT_CONFIRMED", "Change must reference a confirmed finding"));
  }
  if (mission.snapshots[proposal.snapshotId] === undefined || finding.snapshotId !== proposal.snapshotId) {
    return Err(MakeError("integrity_failure", "CHANGE_SNAPSHOT_MISMATCH", "Change snapshot must match confirmed finding snapshot"));
  }
  if (!(REMEDIATION_CLASSES as readonly string[]).includes(proposal.remediationClass)) {
    return Err(MakeError("invalid_input", "UNKNOWN_REMEDIATION_CLASS", "Remediation class is not recognized"));
  }
  if (!(DECLARED_RISKS as readonly string[]).includes(proposal.declaredRisk)) {
    return Err(MakeError("invalid_input", "UNKNOWN_DECLARED_RISK", "Declared risk is not recognized"));
  }
  for (const [field, value] of [
    ["intendedEffect", proposal.intendedEffect],
    ["acceptanceCriteria", proposal.acceptanceCriteria],
  ] as const) {
    const textCheck = ValidateChangeText(value, field);
    if (!textCheck.ok) {
      return textCheck;
    }
  }
  const paths = ParseRepositoryPathSet(proposal.permittedPaths);
  if (!paths.ok) {
    return paths;
  }
  const scopeCheck = CheckWithinWriteScope(policy.value, paths.value);
  if (!scopeCheck.ok) {
    return scopeCheck;
  }
  const checks = NormalizeRequiredChecks(proposal.requiredChecks);
  if (!checks.ok) {
    return checks;
  }
  const scopeFields: ChangeScopeFields = {
    changeId: proposal.changeId,
    createdInRevision: mission.currentRevisionId,
    findingId: proposal.findingId,
    snapshotId: proposal.snapshotId,
    permittedPaths: paths.value,
    intendedEffect: proposal.intendedEffect,
    acceptanceCriteria: proposal.acceptanceCriteria,
    requiredChecks: checks.value,
    remediationClass: proposal.remediationClass,
    declaredRisk: proposal.declaredRisk,
  };
  const scopeDigest = ComputeChangeScopeDigest(scopeFields);
  if (!scopeDigest.ok) {
    return scopeDigest;
  }
  const record: ChangeRecord = {
    ...scopeFields,
    createdInRevision: mission.currentRevisionId,
    proposedBy: actor,
    scopeDigest: scopeDigest.value,
    status: "proposed",
    authorization: null,
    candidate: null,
    checkResults: [],
    closingReason: null,
  };
  return CommitChangeUpdate(mission, record, null, actor, clock, "code_change_proposed", {
    causationId,
    details: {
      findingId: record.findingId,
      scopeDigest: record.scopeDigest,
      permittedPaths: record.permittedPaths,
      requiredChecks: record.requiredChecks,
      remediationClass: record.remediationClass,
      declaredRisk: record.declaredRisk,
    },
  });
}

export function AuthorizeCodeChange(
  mission: Mission,
  input: AuthorizeCodeChangeInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, new Set<ActorRole>(["coordinator"]), "authorize a code change");
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const policy = RequireOpenMission(mission);
  if (!policy.ok) {
    return policy;
  }
  const loaded = LoadChange(mission, input.changeId);
  if (!loaded.ok) {
    return loaded;
  }
  const change = loaded.value;
  const statusCheck = RequireStatus(change, "proposed");
  if (!statusCheck.ok) {
    return statusCheck;
  }
  const recomputed = ComputeChangeScopeDigest(change);
  if (!recomputed.ok) {
    return recomputed;
  }
  if (recomputed.value !== change.scopeDigest) {
    return Err(MakeError("integrity_failure", "CHANGE_SCOPE_DIGEST_MISMATCH", "Stored change no longer matches its scope digest"));
  }
  const scopeCheck = CheckWithinWriteScope(policy.value, change.permittedPaths);
  if (!scopeCheck.ok) {
    return scopeCheck;
  }

  const decision = EvaluateChangeProposal(policy.value.remediation, change);
  if (input.approvalId === null) {
    if (decision.kind !== "within_envelope") {
      return Err(
        MakeError("authorization_violation", "APPROVAL_REQUIRED", "Change is outside the pre-authorized remediation envelope", {
          reasons: decision.reasons.map((reason) => `${reason.code}: ${reason.detail}`),
        }),
      );
    }
    const authorization: ChangeAuthorization = {
      basis: "policy_envelope",
      policyId: policy.value.policyId,
      envelopeDigest: decision.envelopeDigest,
    };
    return CommitChangeUpdate(mission, { ...change, status: "authorized", authorization }, "proposed", actor, clock, "code_change_authorized", {
      causationId,
      details: { basis: authorization.basis, policyId: authorization.policyId, envelopeDigest: authorization.envelopeDigest },
    });
  }

  const target = ChangeApprovalTargetFor(change);
  const approval = CheckApprovalValidity(mission, input.approvalId, target.actionKind, target.scopeDigest, target.targetRefs, clock);
  if (!approval.ok) {
    return approval;
  }
  const authorization: ChangeAuthorization = {
    basis: "human_approval",
    policyId: policy.value.policyId,
    approvalId: input.approvalId,
  };
  const committed = CommitChangeUpdate(
    mission,
    { ...change, status: "authorized", authorization },
    "proposed",
    actor,
    clock,
    "code_change_authorized",
    {
      causationId,
      approvalId: input.approvalId,
      details: {
        basis: authorization.basis,
        policyId: authorization.policyId,
        envelopeReasons: decision.kind === "approval_required" ? decision.reasons.map((reason) => reason.code) : [],
      },
    },
  );
  if (!committed.ok) {
    return committed;
  }
  const consumption: ApprovalConsumption = {
    useId: AsApprovalUseId(`${input.approvalId}:use:${committed.value.event.eventId}`),
    approvalId: input.approvalId,
    eventId: committed.value.event.eventId,
    actionDigest: change.scopeDigest,
    consumedAtUtc: clock.wallClockUtc,
  };
  return Ok({
    mission: {
      ...committed.value.mission,
      approvalConsumptions: [...committed.value.mission.approvalConsumptions, consumption],
    },
    event: committed.value.event,
  });
}

export function BeginCodeChangeExecution(
  mission: Mission,
  changeId: ChangeId,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, new Set<ActorRole>(["coordinator"]), "start code change execution");
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const policy = RequireOpenMission(mission);
  if (!policy.ok) {
    return policy;
  }
  if (mission.status !== "running") {
    return Err(MakeError("domain_outcome", "MISSION_NOT_RUNNING", `Change execution requires a running mission, got ${mission.status}`));
  }
  const loaded = LoadChange(mission, changeId);
  if (!loaded.ok) {
    return loaded;
  }
  const statusCheck = RequireStatus(loaded.value, "authorized");
  if (!statusCheck.ok) {
    return statusCheck;
  }
  return CommitChangeUpdate(mission, { ...loaded.value, status: "executing" }, "authorized", actor, clock, "code_change_executing", {
    causationId,
  });
}

function CheckCandidatePaths(change: ChangeRecord, changedPaths: readonly ChangedPath[]): RainbaseError | null {
  if (changedPaths.length === 0) {
    return MakeError("domain_outcome", "EMPTY_CANDIDATE", "Candidate changes no files");
  }
  if (changedPaths.length > MAX_CHANGED_PATHS) {
    return MakeError("resource_limit", "TOO_MANY_CHANGED_PATHS", `Candidate changes more than ${String(MAX_CHANGED_PATHS)} files`);
  }
  const seen = new Set<string>();
  const policyBasis = change.authorization?.basis === "policy_envelope";
  for (const entry of changedPaths) {
    const parsed = ParseRepositoryPath(entry.path);
    if (!parsed.ok || parsed.value !== entry.path) {
      return MakeError("integrity_failure", "NON_CANONICAL_CHANGED_PATH", `Changed path ${entry.path} is not canonical`);
    }
    if (!(CHANGED_PATH_KINDS as readonly string[]).includes(entry.kind)) {
      return MakeError("integrity_failure", "UNKNOWN_CHANGE_KIND", `Changed path ${entry.path} has unknown kind`);
    }
    if (seen.has(entry.path)) {
      return MakeError("integrity_failure", "DUPLICATE_CHANGED_PATH", `Changed path ${entry.path} appears twice`);
    }
    seen.add(entry.path);
    if (!IsPathWithinAny(entry.path, change.permittedPaths)) {
      return MakeError("authorization_violation", "PATH_OUTSIDE_PERMITTED_PATHS", `Changed path ${entry.path} is outside permitted paths`);
    }
    if (policyBasis && ClassifySensitivePath(entry.path).length > 0) {
      return MakeError(
        "authorization_violation",
        "SENSITIVE_PATH_REQUIRES_APPROVAL",
        `Changed path ${entry.path} is sensitive and the change was authorized by policy only`,
      );
    }
    if (policyBasis && entry.kind === "deleted") {
      return MakeError(
        "authorization_violation",
        "DELETION_REQUIRES_APPROVAL",
        `Deleting ${entry.path} requires human approval`,
      );
    }
  }
  return null;
}

export function CheckCandidateChangeSet(change: ChangeRecord, changedPaths: readonly ChangedPath[]): Result<void> {
  const problem = CheckCandidatePaths(change, changedPaths);
  return problem === null ? Ok(undefined) : Err(problem);
}

function CheckDiffArtifact(mission: Mission, change: ChangeRecord, candidate: CandidateCommit): RainbaseError | null {
  const artifact = mission.artifacts[candidate.diffArtifactId];
  if (artifact?.status !== "durable") {
    return MakeError("integrity_failure", "DIFF_ARTIFACT_NOT_DURABLE", "Candidate diff artifact must be durable");
  }
  if (artifact.digest !== candidate.diffDigest) {
    return MakeError("integrity_failure", "DIFF_DIGEST_MISMATCH", "Candidate diff digest does not match its artifact");
  }
  if (artifact.snapshotId !== change.snapshotId) {
    return MakeError("integrity_failure", "DIFF_SNAPSHOT_MISMATCH", "Candidate diff artifact belongs to another snapshot");
  }
  return null;
}

function CheckCandidateIdentity(mission: Mission, change: ChangeRecord, candidate: CandidateCommit): RainbaseError | null {
  if (!FULL_COMMIT_PATTERN.test(candidate.commit) || !FULL_COMMIT_PATTERN.test(candidate.baseCommit)) {
    return MakeError("invalid_input", "INVALID_COMMIT_SHA", "Candidate and base commits must be full 40-character SHAs");
  }
  const snapshot = mission.snapshots[change.snapshotId];
  if (snapshot?.commit !== candidate.baseCommit) {
    return MakeError("integrity_failure", "BASE_COMMIT_MISMATCH", "Candidate base commit differs from the change snapshot commit");
  }
  if (candidate.commit === candidate.baseCommit) {
    return MakeError("domain_outcome", "EMPTY_CANDIDATE", "Candidate commit equals the base commit");
  }
  return null;
}

export function RecordCandidateCommit(
  mission: Mission,
  changeId: ChangeId,
  candidate: CandidateCommit,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, new Set<ActorRole>(["coordinator"]), "record a candidate commit");
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const policy = RequireOpenMission(mission);
  if (!policy.ok) {
    return policy;
  }
  const loaded = LoadChange(mission, changeId);
  if (!loaded.ok) {
    return loaded;
  }
  const change = loaded.value;
  const statusCheck = RequireStatus(change, "executing");
  if (!statusCheck.ok) {
    return statusCheck;
  }
  const problem =
    CheckCandidateIdentity(mission, change, candidate) ??
    CheckCandidatePaths(change, candidate.changedPaths) ??
    CheckDiffArtifact(mission, change, candidate);
  if (problem !== null) {
    return Err(problem);
  }
  const stored: CandidateCommit = {
    ...candidate,
    changedPaths: [...candidate.changedPaths].sort((left, right) => left.path.localeCompare(right.path)),
  };
  return CommitChangeUpdate(mission, { ...change, status: "validating", candidate: stored }, "executing", actor, clock, "candidate_commit_recorded", {
    causationId,
    outputArtifactIds: [candidate.diffArtifactId],
    details: {
      candidateCommit: stored.commit,
      baseCommit: stored.baseCommit,
      diffDigest: stored.diffDigest,
      changedPathCount: stored.changedPaths.length,
    },
  });
}

function CheckEvidenceArtifacts(mission: Mission, change: ChangeRecord, artifactIds: readonly ArtifactId[]): RainbaseError | null {
  if (artifactIds.length === 0 || artifactIds.length > MAX_EVIDENCE_PER_CHECK) {
    return MakeError(
      "invalid_input",
      "INVALID_CHECK_EVIDENCE",
      `A check result needs 1 to ${String(MAX_EVIDENCE_PER_CHECK)} evidence artifacts`,
    );
  }
  for (const artifactId of artifactIds) {
    const artifact = mission.artifacts[artifactId];
    if (artifact?.status !== "durable") {
      return MakeError("integrity_failure", "CHECK_EVIDENCE_NOT_DURABLE", `Evidence artifact ${artifactId} is not durable`);
    }
    if (artifact.snapshotId !== change.snapshotId) {
      return MakeError("integrity_failure", "CHECK_EVIDENCE_SNAPSHOT_MISMATCH", `Evidence artifact ${artifactId} belongs to another snapshot`);
    }
  }
  return null;
}

export function RecordChangeCheckResult(
  mission: Mission,
  changeId: ChangeId,
  result: CheckResultInput,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, new Set<ActorRole>(["coordinator"]), "record a change check result");
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const policy = RequireOpenMission(mission);
  if (!policy.ok) {
    return policy;
  }
  const loaded = LoadChange(mission, changeId);
  if (!loaded.ok) {
    return loaded;
  }
  const change = loaded.value;
  const statusCheck = RequireStatus(change, "validating");
  if (!statusCheck.ok) {
    return statusCheck;
  }
  if (change.candidate === null) {
    return Err(MakeError("invariant_violation", "VALIDATING_WITHOUT_CANDIDATE", "Validating change has no candidate commit"));
  }
  if (result.candidateCommit !== change.candidate.commit) {
    return Err(
      MakeError("integrity_failure", "CHECK_COMMIT_MISMATCH", "Check result is not bound to the change's candidate commit", {
        expected: change.candidate.commit,
        actual: result.candidateCommit,
      }),
    );
  }
  if (!change.requiredChecks.includes(result.kind)) {
    return Err(MakeError("invalid_input", "CHECK_NOT_REQUIRED", `Check ${result.kind} is not declared for this change`));
  }
  if (!(CHECK_OUTCOMES as readonly string[]).includes(result.outcome)) {
    return Err(MakeError("invalid_input", "UNKNOWN_CHECK_OUTCOME", "Check outcome is not recognized"));
  }
  const textCheck = ValidateChangeText(result.summary, "summary");
  if (!textCheck.ok) {
    return textCheck;
  }
  if (change.checkResults.length >= MAX_CHECK_RESULTS) {
    return Err(MakeError("resource_limit", "TOO_MANY_CHECK_RESULTS", `A change records at most ${String(MAX_CHECK_RESULTS)} check results`));
  }
  const evidenceProblem = CheckEvidenceArtifacts(mission, change, result.evidenceArtifactIds);
  if (evidenceProblem !== null) {
    return Err(evidenceProblem);
  }
  const stored: ChangeCheckResult = { ...result, recordedAtUtc: clock.wallClockUtc };
  return CommitChangeUpdate(
    mission,
    { ...change, checkResults: [...change.checkResults, stored] },
    "validating",
    actor,
    clock,
    "change_check_recorded",
    {
      causationId,
      inputArtifactIds: result.evidenceArtifactIds,
      details: { kind: result.kind, outcome: result.outcome, candidateCommit: result.candidateCommit },
    },
  );
}

export function LatestCheckResult(change: ChangeRecord, kind: ChangeCheckKind): ChangeCheckResult | null {
  const commit = change.candidate?.commit;
  for (let index = change.checkResults.length - 1; index >= 0; index -= 1) {
    const result = change.checkResults[index];
    if (result?.kind === kind && result.candidateCommit === commit) {
      return result;
    }
  }
  return null;
}

export function EvaluateReviewEligibility(mission: Mission, change: ChangeRecord): Result<void> {
  const unmet: string[] = [];
  if (change.authorization === null) {
    unmet.push("authorization");
  }
  const candidate = change.candidate;
  if (candidate === null) {
    unmet.push("candidate_commit");
  } else {
    const problem =
      CheckCandidateIdentity(mission, change, candidate) ??
      CheckCandidatePaths(change, candidate.changedPaths) ??
      CheckDiffArtifact(mission, change, candidate);
    if (problem !== null) {
      unmet.push(problem.code);
    }
    for (const kind of change.requiredChecks) {
      const latest = LatestCheckResult(change, kind);
      if (latest?.outcome !== "pass") {
        unmet.push(`${kind}:${latest?.outcome ?? "missing"}`);
        continue;
      }
      if (CheckEvidenceArtifacts(mission, change, latest.evidenceArtifactIds) !== null) {
        unmet.push(`${kind}:evidence`);
      }
    }
  }
  if (unmet.length > 0) {
    return Err(
      MakeError("domain_outcome", "REVIEW_GATES_UNMET", "Every required check must pass for the exact candidate commit", { unmet }),
    );
  }
  return Ok(undefined);
}

export function MarkChangeReviewReady(
  mission: Mission,
  changeId: ChangeId,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, new Set<ActorRole>(["coordinator"]), "mark a change ready for review");
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const policy = RequireOpenMission(mission);
  if (!policy.ok) {
    return policy;
  }
  const loaded = LoadChange(mission, changeId);
  if (!loaded.ok) {
    return loaded;
  }
  const change = loaded.value;
  const statusCheck = RequireStatus(change, "validating");
  if (!statusCheck.ok) {
    return statusCheck;
  }
  const eligible = EvaluateReviewEligibility(mission, change);
  if (!eligible.ok) {
    return eligible;
  }
  const evidence = change.requiredChecks.flatMap((kind) => LatestCheckResult(change, kind)?.evidenceArtifactIds ?? []);
  return CommitChangeUpdate(mission, { ...change, status: "review_ready" }, "validating", actor, clock, "code_change_review_ready", {
    causationId,
    inputArtifactIds: evidence,
    details: { candidateCommit: change.candidate?.commit ?? null, requiredChecks: change.requiredChecks },
  });
}

function CloseChange(
  mission: Mission,
  changeId: ChangeId,
  reason: string,
  target: "rejected" | "abandoned",
  allowed: ReadonlySet<ChangeStatus>,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null,
): Result<MissionChange> {
  const roleCheck = RequireRole(actor, CLOSER_ROLES, `mark a change ${target}`);
  if (!roleCheck.ok) {
    return roleCheck;
  }
  const textCheck = ValidateChangeText(reason, "reason");
  if (!textCheck.ok) {
    return textCheck;
  }
  const loaded = LoadChange(mission, changeId);
  if (!loaded.ok) {
    return loaded;
  }
  const change = loaded.value;
  if (!allowed.has(change.status)) {
    return Err(MakeError("domain_outcome", "INVALID_CHANGE_TRANSITION", `Cannot mark a ${change.status} change ${target}`));
  }
  return CommitChangeUpdate(mission, { ...change, status: target, closingReason: reason }, change.status, actor, clock, `code_change_${target}`, {
    causationId,
    details: { reason },
  });
}

export function RejectCodeChange(
  mission: Mission,
  changeId: ChangeId,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  return CloseChange(mission, changeId, reason, "rejected", REJECTABLE_STATUSES, actor, clock, causationId);
}

export function AbandonCodeChange(
  mission: Mission,
  changeId: ChangeId,
  reason: string,
  actor: Actor,
  clock: ClockReading,
  causationId: EventId | null = null,
): Result<MissionChange> {
  return CloseChange(mission, changeId, reason, "abandoned", ABANDONABLE_STATUSES, actor, clock, causationId);
}
