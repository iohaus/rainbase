import { z } from "zod";
import { ComputeScopeDigest, type CanonicalValue } from "./canonical.ts";
import type { Digest } from "./ids.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";

export const REMEDIATION_CLASSES = ["maintainability", "reliability", "security", "test", "documentation"] as const;
export type RemediationClass = (typeof REMEDIATION_CLASSES)[number];

export const DECLARED_RISKS = ["low_bounded", "requires_human_approval"] as const;
export type DeclaredRisk = (typeof DECLARED_RISKS)[number];

export const CHANGE_CHECK_KINDS = ["build_and_tests", "sonarqube_quality_gate", "formal_recheck"] as const;
export type ChangeCheckKind = (typeof CHANGE_CHECK_KINDS)[number];

export const MANDATORY_CHANGE_CHECKS: readonly ChangeCheckKind[] = ["build_and_tests", "sonarqube_quality_gate"];

export const PULL_REQUEST_POLICIES = ["automatic", "approval_required"] as const;
export type PullRequestPolicy = (typeof PULL_REQUEST_POLICIES)[number];

export const REPOSITORY_ACTIONS = [
  "push_candidate_branch",
  "open_draft_pull_request",
  "mark_pull_request_ready",
  "merge_pull_request",
  "deploy",
] as const;
export type RepositoryAction = (typeof REPOSITORY_ACTIONS)[number];

export const SENSITIVE_PATH_CATEGORIES = [
  "dependency_manifest",
  "build_configuration",
  "ci_configuration",
  "deployment_configuration",
  "security_policy",
  "secrets_or_credentials",
  "access_control",
  "repository_metadata",
] as const;
export type SensitivePathCategory = (typeof SENSITIVE_PATH_CATEGORIES)[number];

export const MAX_REPOSITORY_PATH_LENGTH = 512;
export const MAX_PERMITTED_PATHS = 64;

export interface RemediationEnvelope {
  readonly permittedPaths: readonly string[];
  readonly allowedClasses: readonly RemediationClass[];
  readonly automaticCodingWorker: boolean;
  readonly maxPermittedPaths: number;
  readonly pullRequestPolicy: PullRequestPolicy;
}

export interface ApprovalReason {
  readonly code: string;
  readonly detail: string;
}

export type ChangeAuthorizationDecision =
  | { readonly kind: "within_envelope"; readonly envelopeDigest: Digest }
  | { readonly kind: "approval_required"; readonly reasons: readonly ApprovalReason[] };

export type RepositoryActionDecision =
  | { readonly kind: "automatic"; readonly envelopeDigest: Digest }
  | { readonly kind: "approval_required"; readonly reasons: readonly ApprovalReason[] }
  | { readonly kind: "human_reserved" };

export interface ProposalScope {
  readonly permittedPaths: readonly string[];
  readonly remediationClass: RemediationClass;
  readonly declaredRisk: DeclaredRisk;
}

const FIRST_PRINTABLE_CODE = 0x20;
const DELETE_CODE = 0x7f;

function ContainsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < FIRST_PRINTABLE_CODE || code === DELETE_CODE) {
      return true;
    }
  }
  return false;
}

const RemediationEnvelopeSchema = z.strictObject({
  permittedPaths: z.array(z.string()).min(1).max(MAX_PERMITTED_PATHS),
  allowedClasses: z.array(z.enum(REMEDIATION_CLASSES)).min(1),
  automaticCodingWorker: z.boolean(),
  maxPermittedPaths: z.number().int().min(1).max(MAX_PERMITTED_PATHS),
  pullRequestPolicy: z.enum(PULL_REQUEST_POLICIES),
});

const DEPENDENCY_MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "pipfile",
  "pipfile.lock",
  "poetry.lock",
  "pyproject.toml",
  "go.mod",
  "go.sum",
  "cargo.toml",
  "cargo.lock",
  "gemfile",
  "gemfile.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
]);

const DEPENDENCY_MANIFEST_PATTERN = /^requirements[^/]*\.txt$/;

const BUILD_CONFIGURATION_NAMES: ReadonlySet<string> = new Set([
  "makefile",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  "sonar-project.properties",
  ".babelrc",
  ".swcrc",
  ".editorconfig",
  ".prettierrc",
]);

const BUILD_CONFIGURATION_PREFIXES: readonly string[] = [
  "tsconfig",
  "eslint.config",
  ".eslintrc",
  "vitest.config",
  "vite.config",
  "jest.config",
  "babel.config",
  "webpack.config",
  "rollup.config",
  "esbuild.config",
  "prettier.config",
];

const BUILD_CONFIGURATION_DIRECTORIES: ReadonlySet<string> = new Set([".husky", ".vscode", ".devcontainer"]);

const CI_CONFIGURATION_NAMES: ReadonlySet<string> = new Set([
  ".gitlab-ci.yml",
  "jenkinsfile",
  "azure-pipelines.yml",
  ".travis.yml",
  "bitbucket-pipelines.yml",
]);

const CI_CONFIGURATION_DIRECTORIES: ReadonlySet<string> = new Set([".github", ".circleci", ".buildkite", ".gitlab"]);

const DEPLOYMENT_NAMES: ReadonlySet<string> = new Set([
  ".dockerignore",
  "procfile",
  "vercel.json",
  "netlify.toml",
  "fly.toml",
  "serverless.yml",
  "serverless.yaml",
  "app.yaml",
]);

const DEPLOYMENT_PREFIXES: readonly string[] = ["dockerfile", "docker-compose", "compose."];
const DEPLOYMENT_SUFFIXES: readonly string[] = [".dockerfile", ".tf", ".tfvars", ".hcl"];
const DEPLOYMENT_DIRECTORIES: ReadonlySet<string> = new Set(["k8s", "kubernetes", "helm", "charts", "terraform", "deploy", "deployment", "infra"]);

const SECURITY_POLICY_NAMES: ReadonlySet<string> = new Set(["security.md", "codeowners", "security.txt"]);

const SECRET_NAMES: ReadonlySet<string> = new Set([".env", ".netrc", ".pgpass", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
const SECRET_PREFIXES: readonly string[] = [".env.", "credentials", "secrets", "id_rsa", "id_ed25519"];
const SECRET_SUFFIXES: readonly string[] = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".crt", ".cer", ".der", ".asc", ".gpg"];

const ACCESS_CONTROL_SEGMENT_PATTERN =
  /^(auth|authn|authz|oauth|oidc|saml|sso|login|session|sessions|permission|permissions|acl|acls|rbac|abac|credential|credentials|secret|secrets|crypto|token|tokens|jwt|password|passwords)([._-].*)?$/;

const REPOSITORY_METADATA_NAMES: ReadonlySet<string> = new Set(["license", "license.md", "license.txt", "copying", "notice"]);

export function ParseRepositoryPath(raw: string): Result<string> {
  if (raw.length === 0 || raw.length > MAX_REPOSITORY_PATH_LENGTH) {
    return Err(
      MakeError("invalid_input", "INVALID_REPOSITORY_PATH", "Repository path must be 1 to 512 characters", {
        length: raw.length,
      }),
    );
  }
  if (ContainsControlCharacter(raw) || raw.includes("\\")) {
    return Err(MakeError("invalid_input", "INVALID_REPOSITORY_PATH", "Repository path contains a control character or backslash"));
  }
  if (raw.startsWith("/")) {
    return Err(MakeError("invalid_input", "ABSOLUTE_REPOSITORY_PATH", "Repository path must be relative", { path: raw }));
  }
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return Err(
        MakeError("invalid_input", "NON_CANONICAL_REPOSITORY_PATH", "Repository path has an empty, '.' or '..' segment", {
          path: raw,
        }),
      );
    }
    if (segment.toLowerCase() === ".git") {
      return Err(MakeError("invalid_input", "GIT_DIRECTORY_PATH", "Repository path cannot address the .git directory", { path: raw }));
    }
  }
  return Ok(trimmed);
}

export function ParseRepositoryPathSet(rawPaths: readonly string[]): Result<readonly string[]> {
  if (rawPaths.length === 0) {
    return Err(MakeError("invalid_input", "EMPTY_PATH_SET", "At least one repository path is required"));
  }
  if (rawPaths.length > MAX_PERMITTED_PATHS) {
    return Err(
      MakeError("resource_limit", "TOO_MANY_PATHS", `At most ${String(MAX_PERMITTED_PATHS)} repository paths are allowed`, {
        count: rawPaths.length,
      }),
    );
  }
  const normalized = new Set<string>();
  for (const raw of rawPaths) {
    const parsed = ParseRepositoryPath(raw);
    if (!parsed.ok) {
      return parsed;
    }
    normalized.add(parsed.value);
  }
  return Ok([...normalized].sort((left, right) => left.localeCompare(right)));
}

export function IsPathWithin(path: string, scope: string): boolean {
  return path === scope || path.startsWith(`${scope}/`);
}

export function IsPathWithinAny(path: string, scopes: readonly string[]): boolean {
  return scopes.some((scope) => IsPathWithin(path, scope));
}

function MatchesAnyPrefix(name: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => name.startsWith(prefix));
}

function MatchesAnySuffix(name: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => name.endsWith(suffix));
}

export function ClassifySensitivePath(path: string): readonly SensitivePathCategory[] {
  const segments = path.toLowerCase().split("/");
  const name = segments[segments.length - 1] ?? "";
  const directories = segments.slice(0, -1);
  const found = new Set<SensitivePathCategory>();

  if (DEPENDENCY_MANIFEST_NAMES.has(name) || DEPENDENCY_MANIFEST_PATTERN.test(name)) {
    found.add("dependency_manifest");
  }
  if (
    BUILD_CONFIGURATION_NAMES.has(name) ||
    MatchesAnyPrefix(name, BUILD_CONFIGURATION_PREFIXES) ||
    segments.some((segment) => BUILD_CONFIGURATION_DIRECTORIES.has(segment))
  ) {
    found.add("build_configuration");
  }
  if (CI_CONFIGURATION_NAMES.has(name) || segments.some((segment) => CI_CONFIGURATION_DIRECTORIES.has(segment))) {
    found.add("ci_configuration");
  }
  if (
    DEPLOYMENT_NAMES.has(name) ||
    MatchesAnyPrefix(name, DEPLOYMENT_PREFIXES) ||
    MatchesAnySuffix(name, DEPLOYMENT_SUFFIXES) ||
    directories.some((segment) => DEPLOYMENT_DIRECTORIES.has(segment))
  ) {
    found.add("deployment_configuration");
  }
  if (SECURITY_POLICY_NAMES.has(name)) {
    found.add("security_policy");
  }
  if (SECRET_NAMES.has(name) || MatchesAnyPrefix(name, SECRET_PREFIXES) || MatchesAnySuffix(name, SECRET_SUFFIXES)) {
    found.add("secrets_or_credentials");
  }
  if (segments.some((segment) => ACCESS_CONTROL_SEGMENT_PATTERN.test(segment))) {
    found.add("access_control");
  }
  if (REPOSITORY_METADATA_NAMES.has(name) || segments.some((segment) => segment.startsWith(".git"))) {
    found.add("repository_metadata");
  }
  return SENSITIVE_PATH_CATEGORIES.filter((category) => found.has(category));
}

export function ParseRemediationEnvelope(raw: unknown): Result<RemediationEnvelope> {
  const checked = RemediationEnvelopeSchema.safeParse(raw);
  if (!checked.success) {
    return Err(
      MakeError("invalid_input", "INVALID_REMEDIATION_ENVELOPE", "Remediation envelope failed validation", {
        issues: checked.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      }),
    );
  }
  const paths = ParseRepositoryPathSet(checked.data.permittedPaths);
  if (!paths.ok) {
    return paths;
  }
  const classes = [...new Set(checked.data.allowedClasses)].sort((left, right) => left.localeCompare(right));
  return Ok({
    permittedPaths: paths.value,
    allowedClasses: classes,
    automaticCodingWorker: checked.data.automaticCodingWorker,
    maxPermittedPaths: checked.data.maxPermittedPaths,
    pullRequestPolicy: checked.data.pullRequestPolicy,
  });
}

export function ComputeEnvelopeDigest(envelope: RemediationEnvelope): Result<Digest> {
  const canonical: CanonicalValue = {
    allowedClasses: [...envelope.allowedClasses],
    automaticCodingWorker: envelope.automaticCodingWorker,
    maxPermittedPaths: envelope.maxPermittedPaths,
    permittedPaths: [...envelope.permittedPaths],
    pullRequestPolicy: envelope.pullRequestPolicy,
  };
  return ComputeScopeDigest(canonical);
}

function LoadEnvelope(raw: unknown): Result<{ readonly envelope: RemediationEnvelope; readonly digest: Digest }, ApprovalReason> {
  if (raw === null || raw === undefined) {
    return Err({ code: "NO_REMEDIATION_ENVELOPE", detail: "Mission policy pre-authorizes no remediation" });
  }
  const parsed = ParseRemediationEnvelope(raw);
  if (!parsed.ok) {
    return Err({ code: "INVALID_REMEDIATION_ENVELOPE", detail: parsed.error.message });
  }
  const digest = ComputeEnvelopeDigest(parsed.value);
  if (!digest.ok) {
    return Err({ code: "INVALID_REMEDIATION_ENVELOPE", detail: digest.error.message });
  }
  return Ok({ envelope: parsed.value, digest: digest.value });
}

export function EvaluateChangeProposal(rawEnvelope: unknown, proposal: ProposalScope): ChangeAuthorizationDecision {
  const loaded = LoadEnvelope(rawEnvelope);
  if (!loaded.ok) {
    return { kind: "approval_required", reasons: [loaded.error] };
  }
  const { envelope, digest } = loaded.value;
  const reasons: ApprovalReason[] = [];

  if (!envelope.automaticCodingWorker) {
    reasons.push({ code: "CODING_WORKER_NOT_AUTOMATIC", detail: "Mission policy requires approval for every coding-worker run" });
  }
  if (proposal.declaredRisk !== "low_bounded") {
    reasons.push({ code: "DECLARED_RISK_NOT_LOW", detail: `Proposal declares risk ${proposal.declaredRisk}` });
  }
  if (!envelope.allowedClasses.includes(proposal.remediationClass)) {
    reasons.push({
      code: "REMEDIATION_CLASS_NOT_ALLOWED",
      detail: `Remediation class ${proposal.remediationClass} is outside the approved envelope`,
    });
  }
  const paths = ParseRepositoryPathSet(proposal.permittedPaths);
  if (!paths.ok) {
    reasons.push({ code: "UNCLASSIFIABLE_PATHS", detail: paths.error.message });
    return { kind: "approval_required", reasons };
  }
  if (paths.value.length > envelope.maxPermittedPaths) {
    reasons.push({
      code: "TOO_MANY_PATHS",
      detail: `Proposal names ${String(paths.value.length)} paths; envelope allows ${String(envelope.maxPermittedPaths)}`,
    });
  }
  for (const path of paths.value) {
    if (!IsPathWithinAny(path, envelope.permittedPaths)) {
      reasons.push({ code: "PATH_OUTSIDE_ENVELOPE", detail: path });
    }
    for (const category of ClassifySensitivePath(path)) {
      reasons.push({ code: "SENSITIVE_PATH", detail: `${path} (${category})` });
    }
  }
  if (reasons.length > 0) {
    return { kind: "approval_required", reasons };
  }
  return { kind: "within_envelope", envelopeDigest: digest };
}

export function EvaluateRepositoryAction(rawEnvelope: unknown, action: RepositoryAction): RepositoryActionDecision {
  if (action === "merge_pull_request" || action === "deploy") {
    return { kind: "human_reserved" };
  }
  const loaded = LoadEnvelope(rawEnvelope);
  if (!loaded.ok) {
    return { kind: "approval_required", reasons: [loaded.error] };
  }
  if (loaded.value.envelope.pullRequestPolicy !== "automatic") {
    return {
      kind: "approval_required",
      reasons: [{ code: "PULL_REQUEST_APPROVAL_REQUIRED", detail: `Mission policy requires approval for ${action}` }],
    };
  }
  return { kind: "automatic", envelopeDigest: loaded.value.digest };
}
