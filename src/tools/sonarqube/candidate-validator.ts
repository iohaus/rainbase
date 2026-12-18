import { Err, MakeError, Ok, SHA256Hex, type Digest, type Result } from "../../state/index.ts";
import type { SonarQubeClient } from "./sonarqube-client.ts";

const FULL_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
const DEFAULT_MAX_POLLS = 20;
const DEFAULT_POLL_INTERVAL_MS = 1_500;

export interface SonarReportTask {
  readonly projectKey: string;
  readonly ceTaskId: string;
  readonly serverUrl: string | null;
  readonly dashboardUrl: string | null;
  readonly ceTaskUrl: string | null;
  readonly rawDigest: Digest;
}

export interface ScannerExecutionResult {
  readonly scannerVersion: string;
  readonly reportTaskContent: string;
  readonly stdout: string;
  readonly stderr: string;
}

export type ScannerExecutor = (input: {
  readonly worktreeDir: string;
  readonly projectKey: string;
  readonly candidateSha: string;
  readonly branch?: string;
  readonly pullRequestKey?: string;
}) => Promise<Result<ScannerExecutionResult>>;

export type SleepFn = (ms: number) => Promise<void>;

export type CandidateValidationOutcome = "pass" | "fail" | "unknown";

export interface CandidateValidationArtifactBundle {
  readonly reportTaskDigest: Digest;
  readonly ceTaskRawJson: string | null;
  readonly ceTaskDigest: Digest | null;
  readonly qualityGateRawJson: string | null;
  readonly qualityGateDigest: Digest | null;
  readonly analysesRawJson: string | null;
  readonly analysesDigest: Digest | null;
}

export interface CandidateValidationResult {
  readonly outcome: CandidateValidationOutcome;
  readonly projectKey: string;
  readonly candidateSha: string;
  readonly observedSha: string | null;
  readonly branch: string | null;
  readonly pullRequestKey: string | null;
  readonly scannerVersion: string;
  readonly ceTaskId: string;
  readonly analysisId: string | null;
  readonly qualityGateStatus: "OK" | "WARN" | "ERROR" | "NONE" | null;
  readonly reason: string;
  readonly artifacts: CandidateValidationArtifactBundle;
}

export interface ValidateCandidateCommitInput {
  readonly client: SonarQubeClient;
  readonly projectKey: string;
  readonly candidateSha: string;
  readonly worktreeDir: string;
  readonly branch?: string;
  readonly pullRequestKey?: string;
  readonly runScanner: ScannerExecutor;
  readonly maxPolls?: number;
  readonly pollIntervalMs?: number;
  readonly sleepFn?: SleepFn;
}

export function ParseReportTaskFile(content: string): Result<SonarReportTask> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim();
    map.set(key, value);
  }
  const projectKey = map.get("projectKey");
  const ceTaskId = map.get("ceTaskId");
  if (projectKey === undefined || projectKey.length === 0 || ceTaskId === undefined || ceTaskId.length === 0) {
    return Err(
      MakeError("integrity_failure", "INVALID_REPORT_TASK", "report-task.txt is missing required projectKey or ceTaskId"),
    );
  }
  return Ok({
    projectKey,
    ceTaskId,
    serverUrl: map.get("serverUrl") ?? null,
    dashboardUrl: map.get("dashboardUrl") ?? null,
    ceTaskUrl: map.get("ceTaskUrl") ?? null,
    rawDigest: SHA256Hex(content),
  });
}

function DefaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function ValidateCandidateCommit(
  input: ValidateCandidateCommitInput,
): Promise<Result<CandidateValidationResult>> {
  if (!FULL_COMMIT_SHA_PATTERN.test(input.candidateSha)) {
    return Err(
      MakeError("invalid_input", "INVALID_CANDIDATE_SHA", "Candidate validation requires an exact 40-char hex commit SHA", {
        candidateSha: input.candidateSha,
      }),
    );
  }

  const modeCheck = await input.client.GetAnalysisMode(input.projectKey);
  if (!modeCheck.ok) {
    return modeCheck;
  }
  if (modeCheck.value.automaticAnalysisEnabled) {
    return Err(
      MakeError(
        "domain_outcome",
        "AUTOMATIC_ANALYSIS_CONFLICT",
        "SonarQube Automatic Analysis is enabled; CI-based commit-bound scanning cannot run concurrently",
        { projectKey: input.projectKey },
      ),
    );
  }

  const scannerResult = await input.runScanner({
    worktreeDir: input.worktreeDir,
    projectKey: input.projectKey,
    candidateSha: input.candidateSha,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.pullRequestKey !== undefined ? { pullRequestKey: input.pullRequestKey } : {}),
  });
  if (!scannerResult.ok) {
    return scannerResult;
  }

  const reportTask = ParseReportTaskFile(scannerResult.value.reportTaskContent);
  if (!reportTask.ok) {
    return reportTask;
  }
  if (reportTask.value.projectKey !== input.projectKey) {
    return Ok({
      outcome: "unknown",
      projectKey: input.projectKey,
      candidateSha: input.candidateSha,
      observedSha: null,
      branch: input.branch ?? null,
      pullRequestKey: input.pullRequestKey ?? null,
      scannerVersion: scannerResult.value.scannerVersion,
      ceTaskId: reportTask.value.ceTaskId,
      analysisId: null,
      qualityGateStatus: null,
      reason: `report-task.txt projectKey (${reportTask.value.projectKey}) does not match expected ${input.projectKey}`,
      artifacts: {
        reportTaskDigest: reportTask.value.rawDigest,
        ceTaskRawJson: null,
        ceTaskDigest: null,
        qualityGateRawJson: null,
        qualityGateDigest: null,
        analysesRawJson: null,
        analysesDigest: null,
      },
    });
  }

  const maxPolls = Math.max(1, input.maxPolls ?? DEFAULT_MAX_POLLS);
  const pollIntervalMs = Math.max(0, input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const sleep = input.sleepFn ?? DefaultSleep;

  let finalCeTask: {
    readonly status: string;
    readonly analysisId: string | null;
    readonly componentKey: string | null;
    readonly branch: string | null;
    readonly pullRequest: string | null;
    readonly errorMessage: string | null;
    readonly rawJson: string;
    readonly rawDigest: Digest;
  } | null = null;

  for (let poll = 1; poll <= maxPolls; poll += 1) {
    const ceRes = await input.client.GetComputeEngineTask(reportTask.value.ceTaskId);
    if (!ceRes.ok) {
      return ceRes;
    }
    finalCeTask = ceRes.value;
    if (ceRes.value.status === "SUCCESS" || ceRes.value.status === "FAILED" || ceRes.value.status === "CANCELED") {
      break;
    }
    if (poll < maxPolls && pollIntervalMs > 0) {
      await sleep(pollIntervalMs);
    }
  }

  if (finalCeTask?.status !== "SUCCESS" || finalCeTask.analysisId === null) {
    return Ok({
      outcome: "unknown",
      projectKey: input.projectKey,
      candidateSha: input.candidateSha,
      observedSha: null,
      branch: input.branch ?? null,
      pullRequestKey: input.pullRequestKey ?? null,
      scannerVersion: scannerResult.value.scannerVersion,
      ceTaskId: reportTask.value.ceTaskId,
      analysisId: finalCeTask?.analysisId ?? null,
      qualityGateStatus: null,
      reason:
        finalCeTask === null
          ? "Compute Engine task could not be queried"
          : `Compute Engine task did not succeed (status=${finalCeTask.status})`,
      artifacts: {
        reportTaskDigest: reportTask.value.rawDigest,
        ceTaskRawJson: finalCeTask?.rawJson ?? null,
        ceTaskDigest: finalCeTask?.rawDigest ?? null,
        qualityGateRawJson: null,
        qualityGateDigest: null,
        analysesRawJson: null,
        analysesDigest: null,
      },
    });
  }

  if (finalCeTask.componentKey !== null && finalCeTask.componentKey !== input.projectKey) {
    return Ok({
      outcome: "unknown",
      projectKey: input.projectKey,
      candidateSha: input.candidateSha,
      observedSha: null,
      branch: finalCeTask.branch,
      pullRequestKey: finalCeTask.pullRequest,
      scannerVersion: scannerResult.value.scannerVersion,
      ceTaskId: reportTask.value.ceTaskId,
      analysisId: finalCeTask.analysisId,
      qualityGateStatus: null,
      reason: `CE task componentKey (${finalCeTask.componentKey}) does not match ${input.projectKey}`,
      artifacts: {
        reportTaskDigest: reportTask.value.rawDigest,
        ceTaskRawJson: finalCeTask.rawJson,
        ceTaskDigest: finalCeTask.rawDigest,
        qualityGateRawJson: null,
        qualityGateDigest: null,
        analysesRawJson: null,
        analysesDigest: null,
      },
    });
  }

  const gateRes = await input.client.GetQualityGateStatus(input.projectKey, { analysisId: finalCeTask.analysisId });
  if (!gateRes.ok) {
    return gateRes;
  }

  const analysesRes = await input.client.ListAnalyses(input.projectKey, {
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    pageSize: 20,
  });
  if (!analysesRes.ok) {
    return analysesRes;
  }

  const matchedAnalysis = analysesRes.value.analyses.find((a) => a.analysisId === finalCeTask.analysisId);
  const observedSha = matchedAnalysis?.revision ?? null;

  if (matchedAnalysis === undefined || observedSha !== input.candidateSha) {
    return Ok({
      outcome: "unknown",
      projectKey: input.projectKey,
      candidateSha: input.candidateSha,
      observedSha,
      branch: finalCeTask.branch ?? input.branch ?? null,
      pullRequestKey: finalCeTask.pullRequest ?? input.pullRequestKey ?? null,
      scannerVersion: scannerResult.value.scannerVersion,
      ceTaskId: reportTask.value.ceTaskId,
      analysisId: finalCeTask.analysisId,
      qualityGateStatus: gateRes.value.status,
      reason:
        matchedAnalysis === undefined
          ? `Analysis ${finalCeTask.analysisId} not found in project analyses`
          : `Analysis revision (${observedSha ?? "missing"}) does not match candidate SHA ${input.candidateSha}`,
      artifacts: {
        reportTaskDigest: reportTask.value.rawDigest,
        ceTaskRawJson: finalCeTask.rawJson,
        ceTaskDigest: finalCeTask.rawDigest,
        qualityGateRawJson: gateRes.value.rawJson,
        qualityGateDigest: gateRes.value.rawDigest,
        analysesRawJson: analysesRes.value.rawJson,
        analysesDigest: analysesRes.value.rawDigest,
      },
    });
  }

  const outcome: CandidateValidationOutcome =
    gateRes.value.status === "OK" ? "pass" : gateRes.value.status === "ERROR" ? "fail" : "unknown";

  return Ok({
    outcome,
    projectKey: input.projectKey,
    candidateSha: input.candidateSha,
    observedSha,
    branch: finalCeTask.branch ?? input.branch ?? null,
    pullRequestKey: finalCeTask.pullRequest ?? input.pullRequestKey ?? null,
    scannerVersion: scannerResult.value.scannerVersion,
    ceTaskId: reportTask.value.ceTaskId,
    analysisId: finalCeTask.analysisId,
    qualityGateStatus: gateRes.value.status,
    reason:
      outcome === "pass"
        ? "Quality gate OK for exact candidate commit SHA"
        : outcome === "fail"
          ? "Quality gate ERROR for exact candidate commit SHA"
          : `Quality gate returned inconclusive status (${gateRes.value.status})`,
    artifacts: {
      reportTaskDigest: reportTask.value.rawDigest,
      ceTaskRawJson: finalCeTask.rawJson,
      ceTaskDigest: finalCeTask.rawDigest,
      qualityGateRawJson: gateRes.value.rawJson,
      qualityGateDigest: gateRes.value.rawDigest,
      analysesRawJson: analysesRes.value.rawJson,
      analysesDigest: analysesRes.value.rawDigest,
    },
  });
}
