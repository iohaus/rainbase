import { z } from "zod";
import { Err, MakeError, Ok, SHA256Hex, type Digest, type Result } from "../../state/index.ts";
import { StripTrailingSlashes, type FetchLike } from "../github/github-client.ts";

const DEFAULT_SONARQUBE_URL = "https://sonarcloud.io";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PAGE_SIZE = 100;
const MAX_PAGES = 10;

export interface SonarQubeClientOptions {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly organization?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchLike;
}

const SonarIssueSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  severity: z.string().min(1),
  component: z.string().min(1),
  message: z.string(),
  status: z.string().min(1),
  line: z.number().int().positive().optional(),
  type: z.string().optional(),
  effort: z.string().optional(),
});

const SonarIssuesSearchResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  p: z.number().int().positive(),
  ps: z.number().int().positive(),
  issues: z.array(SonarIssueSchema),
});

const SonarQualityGateConditionSchema = z.object({
  status: z.string(),
  metricKey: z.string(),
  comparator: z.string().optional(),
  errorThreshold: z.string().optional(),
  actualValue: z.string().optional(),
});

const SonarQualityGateResponseSchema = z.object({
  projectStatus: z.object({
    status: z.enum(["OK", "WARN", "ERROR", "NONE"]),
    conditions: z.array(SonarQualityGateConditionSchema).optional(),
  }),
});

const SonarAnalysisSchema = z.object({
  key: z.string().min(1),
  date: z.string().min(1),
  projectVersion: z.string().optional(),
  revision: z.string().optional(),
});

const SonarAnalysesResponseSchema = z.object({
  analyses: z.array(SonarAnalysisSchema),
});

const SonarCeTaskResponseSchema = z.object({
  task: z.object({
    id: z.string().min(1),
    status: z.enum(["PENDING", "IN_PROGRESS", "SUCCESS", "FAILED", "CANCELED"]),
    analysisId: z.string().min(1).optional(),
    componentKey: z.string().min(1).optional(),
    branch: z.string().optional(),
    pullRequest: z.string().optional(),
    errorMessage: z.string().optional(),
  }),
});

const SonarSettingsValuesResponseSchema = z.object({
  settings: z.array(
    z.object({
      key: z.string(),
      value: z.string().optional(),
    }),
  ),
});

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly component: string;
  readonly message: string;
  readonly status: string;
  readonly line: number | null;
  readonly type: string | null;
  readonly effort: string | null;
}

export interface SonarIssuesPageResult {
  readonly projectKey: string;
  readonly branch: string | null;
  readonly pullRequest: string | null;
  readonly total: number;
  readonly issues: readonly SonarIssue[];
  readonly queriedAtUtc: string;
  readonly rawPages: readonly { readonly rawJson: string; readonly digest: Digest }[];
}

export interface SonarQualityGateResult {
  readonly projectKey: string;
  readonly analysisId: string | null;
  readonly branch: string | null;
  readonly pullRequest: string | null;
  readonly status: "OK" | "WARN" | "ERROR" | "NONE";
  readonly conditions: readonly {
    readonly status: string;
    readonly metricKey: string;
    readonly actualValue: string | null;
    readonly errorThreshold: string | null;
  }[];
  readonly queriedAtUtc: string;
  readonly rawJson: string;
  readonly rawDigest: Digest;
}

export interface SonarAnalysisRecord {
  readonly analysisId: string;
  readonly date: string;
  readonly projectVersion: string | null;
  readonly revision: string | null;
}

export interface SonarAnalysesResult {
  readonly projectKey: string;
  readonly branch: string | null;
  readonly analyses: readonly SonarAnalysisRecord[];
  readonly queriedAtUtc: string;
  readonly rawJson: string;
  readonly rawDigest: Digest;
}

export type SonarCeTaskStatus = "PENDING" | "IN_PROGRESS" | "SUCCESS" | "FAILED" | "CANCELED";

export interface SonarCeTaskResult {
  readonly taskId: string;
  readonly status: SonarCeTaskStatus;
  readonly analysisId: string | null;
  readonly componentKey: string | null;
  readonly branch: string | null;
  readonly pullRequest: string | null;
  readonly errorMessage: string | null;
  readonly queriedAtUtc: string;
  readonly rawJson: string;
  readonly rawDigest: Digest;
}

export interface SonarAnalysisModeResult {
  readonly projectKey: string;
  readonly automaticAnalysisEnabled: boolean;
  readonly queriedAtUtc: string;
  readonly rawJson: string;
  readonly rawDigest: Digest;
}

function ClassifySonarHttpError(status: number, url: string): Result<never> {
  if (status === 401 || status === 403) {
    return Err(
      MakeError("authorization_violation", "SONARQUBE_AUTH_FAILED", `SonarQube API rejected credentials (${String(status)})`, {
        status,
        url,
      }),
    );
  }
  if (status === 429 || status >= 500) {
    return Err(
      MakeError("recoverable_external", "SONARQUBE_TRANSIENT_ERROR", `SonarQube API transient error (${String(status)})`, {
        status,
        url,
      }),
    );
  }
  return Err(
    MakeError("invalid_input", "SONARQUBE_REQUEST_FAILED", `SonarQube API request failed (${String(status)})`, {
      status,
      url,
    }),
  );
}

export class SonarQubeClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly organization: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(options: SonarQubeClientOptions = {}) {
    this.baseUrl = StripTrailingSlashes(options.baseUrl ?? DEFAULT_SONARQUBE_URL);
    this.token = options.token;
    this.organization = options.organization;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async FetchRawJson(
    path: string,
  ): Promise<Result<{ readonly json: unknown; readonly rawJson: string; readonly rawDigest: Digest }>> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": "rainbase-sonarqube-client",
    };
    if (this.token !== undefined && this.token.trim().length > 0) {
      headers["authorization"] = `Bearer ${this.token}`;
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error: unknown) {
      return Err(
        MakeError("recoverable_external", "SONARQUBE_NETWORK_ERROR", "SonarQube API request failed", {
          url,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }

    if (!response.ok) {
      return ClassifySonarHttpError(response.status, url);
    }

    const rawJson = await response.text();
    const rawDigest = SHA256Hex(rawJson);
    try {
      return Ok({ json: JSON.parse(rawJson) as unknown, rawJson, rawDigest });
    } catch {
      return Err(MakeError("integrity_failure", "SONARQUBE_INVALID_JSON", "SonarQube API returned malformed JSON", { url }));
    }
  }

  async SearchIssues(
    projectKey: string,
    options: {
      readonly organization?: string;
      readonly branch?: string;
      readonly pullRequest?: string;
      readonly resolved?: boolean;
      readonly pageSize?: number;
      readonly maxPages?: number;
    } = {},
  ): Promise<Result<SonarIssuesPageResult>> {
    const organization = options.organization ?? this.organization;
    const pageSize = Math.min(Math.max(1, options.pageSize ?? 50), MAX_PAGE_SIZE);
    const maxPages = Math.min(Math.max(1, options.maxPages ?? 3), MAX_PAGES);
    const issues: SonarIssue[] = [];
    const rawPages: { readonly rawJson: string; readonly digest: Digest }[] = [];
    let total = 0;

    for (let page = 1; page <= maxPages; page += 1) {
      const params = new URLSearchParams({
        componentKeys: projectKey,
        ps: String(pageSize),
        p: String(page),
        resolved: String(options.resolved ?? false),
      });
      if (organization !== undefined && organization.trim().length > 0) {
        params.set("organization", organization);
      }
      if (options.branch !== undefined) {
        params.set("branch", options.branch);
      }
      if (options.pullRequest !== undefined) {
        params.set("pullRequest", options.pullRequest);
      }

      const fetched = await this.FetchRawJson(`/api/issues/search?${params.toString()}`);
      if (!fetched.ok) {
        return fetched;
      }
      const parsed = SonarIssuesSearchResponseSchema.safeParse(fetched.value.json);
      if (!parsed.success) {
        return Err(
          MakeError("integrity_failure", "SONARQUBE_SCHEMA_MISMATCH", "SonarQube issues response failed validation"),
        );
      }
      total = parsed.data.total;
      rawPages.push({ rawJson: fetched.value.rawJson, digest: fetched.value.rawDigest });
      for (const issue of parsed.data.issues) {
        issues.push({
          key: issue.key,
          rule: issue.rule,
          severity: issue.severity,
          component: issue.component,
          message: issue.message,
          status: issue.status,
          line: issue.line ?? null,
          type: issue.type ?? null,
          effort: issue.effort ?? null,
        });
      }
      if (issues.length >= total || parsed.data.issues.length < pageSize) {
        break;
      }
    }

    return Ok({
      projectKey,
      branch: options.branch ?? null,
      pullRequest: options.pullRequest ?? null,
      total,
      issues,
      queriedAtUtc: new Date().toISOString(),
      rawPages,
    });
  }

  async GetQualityGateStatus(
    projectKey: string,
    options: { readonly analysisId?: string; readonly branch?: string; readonly pullRequest?: string } = {},
  ): Promise<Result<SonarQualityGateResult>> {
    const params = new URLSearchParams();
    if (options.analysisId !== undefined) {
      params.set("analysisId", options.analysisId);
    } else {
      params.set("projectKey", projectKey);
      if (options.branch !== undefined) {
        params.set("branch", options.branch);
      }
      if (options.pullRequest !== undefined) {
        params.set("pullRequest", options.pullRequest);
      }
    }

    const fetched = await this.FetchRawJson(`/api/qualitygates/project_status?${params.toString()}`);
    if (!fetched.ok) {
      return fetched;
    }
    const parsed = SonarQualityGateResponseSchema.safeParse(fetched.value.json);
    if (!parsed.success) {
      return Err(
        MakeError("integrity_failure", "SONARQUBE_SCHEMA_MISMATCH", "SonarQube quality gate response failed validation"),
      );
    }

    return Ok({
      projectKey,
      analysisId: options.analysisId ?? null,
      branch: options.branch ?? null,
      pullRequest: options.pullRequest ?? null,
      status: parsed.data.projectStatus.status,
      conditions: (parsed.data.projectStatus.conditions ?? []).map((c) => ({
        status: c.status,
        metricKey: c.metricKey,
        actualValue: c.actualValue ?? null,
        errorThreshold: c.errorThreshold ?? null,
      })),
      queriedAtUtc: new Date().toISOString(),
      rawJson: fetched.value.rawJson,
      rawDigest: fetched.value.rawDigest,
    });
  }

  async ListAnalyses(
    projectKey: string,
    options: { readonly branch?: string; readonly pageSize?: number } = {},
  ): Promise<Result<SonarAnalysesResult>> {
    const pageSize = Math.min(Math.max(1, options.pageSize ?? 20), MAX_PAGE_SIZE);
    const params = new URLSearchParams({
      project: projectKey,
      ps: String(pageSize),
    });
    if (options.branch !== undefined) {
      params.set("branch", options.branch);
    }

    const fetched = await this.FetchRawJson(`/api/project_analyses/search?${params.toString()}`);
    if (!fetched.ok) {
      return fetched;
    }
    const parsed = SonarAnalysesResponseSchema.safeParse(fetched.value.json);
    if (!parsed.success) {
      return Err(
        MakeError("integrity_failure", "SONARQUBE_SCHEMA_MISMATCH", "SonarQube analyses response failed validation"),
      );
    }

    return Ok({
      projectKey,
      branch: options.branch ?? null,
      analyses: parsed.data.analyses.map((a) => ({
        analysisId: a.key,
        date: a.date,
        projectVersion: a.projectVersion ?? null,
        revision: a.revision ?? null,
      })),
      queriedAtUtc: new Date().toISOString(),
      rawJson: fetched.value.rawJson,
      rawDigest: fetched.value.rawDigest,
    });
  }

  async GetComputeEngineTask(ceTaskId: string): Promise<Result<SonarCeTaskResult>> {
    const params = new URLSearchParams({ id: ceTaskId });
    const fetched = await this.FetchRawJson(`/api/ce/task?${params.toString()}`);
    if (!fetched.ok) {
      return fetched;
    }
    const parsed = SonarCeTaskResponseSchema.safeParse(fetched.value.json);
    if (!parsed.success) {
      return Err(
        MakeError("integrity_failure", "SONARQUBE_SCHEMA_MISMATCH", "SonarQube CE task response failed validation"),
      );
    }
    return Ok({
      taskId: parsed.data.task.id,
      status: parsed.data.task.status,
      analysisId: parsed.data.task.analysisId ?? null,
      componentKey: parsed.data.task.componentKey ?? null,
      branch: parsed.data.task.branch ?? null,
      pullRequest: parsed.data.task.pullRequest ?? null,
      errorMessage: parsed.data.task.errorMessage ?? null,
      queriedAtUtc: new Date().toISOString(),
      rawJson: fetched.value.rawJson,
      rawDigest: fetched.value.rawDigest,
    });
  }

  async GetAnalysisMode(projectKey: string): Promise<Result<SonarAnalysisModeResult>> {
    const params = new URLSearchParams({
      component: projectKey,
      keys: "sonar.autoscan.enabled",
    });
    const fetched = await this.FetchRawJson(`/api/settings/values?${params.toString()}`);
    if (!fetched.ok) {
      return fetched;
    }
    const parsed = SonarSettingsValuesResponseSchema.safeParse(fetched.value.json);
    if (!parsed.success) {
      return Err(
        MakeError("integrity_failure", "SONARQUBE_SCHEMA_MISMATCH", "SonarQube settings response failed validation"),
      );
    }
    const autoScanSetting = parsed.data.settings.find((entry) => entry.key === "sonar.autoscan.enabled");
    const automaticAnalysisEnabled = autoScanSetting?.value?.toLowerCase() === "true";
    return Ok({
      projectKey,
      automaticAnalysisEnabled,
      queriedAtUtc: new Date().toISOString(),
      rawJson: fetched.value.rawJson,
      rawDigest: fetched.value.rawDigest,
    });
  }
}
