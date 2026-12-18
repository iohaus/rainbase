import { z } from "zod";
import { Err, MakeError, Ok, SHA256Hex, type Digest, type Result } from "../../state/index.ts";

const DEFAULT_GITHUB_API_URL = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PER_PAGE = 100;
const MAX_PAGES = 10;

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface GitHubClientOptions {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchLike;
}

const GitHubRepositorySchema = z.object({
  full_name: z.string().min(1),
  default_branch: z.string().min(1),
  private: z.boolean(),
  html_url: z.url(),
});

const GitHubIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.string(),
  html_url: z.url(),
  pull_request: z.unknown().optional(),
});

const GitHubPullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.string(),
  html_url: z.url(),
  head: z.object({
    ref: z.string(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
  }),
  base: z.object({
    ref: z.string(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
  }),
});

export interface GitHubRepositoryInfo {
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly htmlUrl: string;
  readonly rawDigest: Digest;
}

export interface GitHubIssueSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly htmlUrl: string;
}

export interface GitHubPullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly htmlUrl: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

function ClassifyHttpError(status: number, url: string): Result<never> {
  if (status === 401 || status === 403) {
    return Err(
      MakeError("authorization_violation", "GITHUB_AUTH_FAILED", `GitHub API rejected credentials (${String(status)})`, {
        status,
        url,
      }),
    );
  }
  if (status === 429 || status >= 500) {
    return Err(
      MakeError("recoverable_external", "GITHUB_TRANSIENT_ERROR", `GitHub API transient error (${String(status)})`, {
        status,
        url,
      }),
    );
  }
  return Err(
    MakeError("invalid_input", "GITHUB_REQUEST_FAILED", `GitHub API request failed (${String(status)})`, {
      status,
      url,
    }),
  );
}

export class GitHubClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;

  constructor(options: GitHubClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async FetchJson(path: string): Promise<Result<{ readonly json: unknown; readonly rawDigest: Digest }>> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "rainbase-github-client",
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
        MakeError("recoverable_external", "GITHUB_NETWORK_ERROR", "GitHub API request failed", {
          url,
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    }

    if (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
      return Err(
        MakeError("recoverable_external", "GITHUB_RATE_LIMITED", "GitHub API rate limit reached", {
          url,
          resetAt: response.headers.get("x-ratelimit-reset") ?? "unknown",
        }),
      );
    }
    if (!response.ok) {
      return ClassifyHttpError(response.status, url);
    }

    const rawText = await response.text();
    const rawDigest = SHA256Hex(rawText);
    try {
      return Ok({ json: JSON.parse(rawText) as unknown, rawDigest });
    } catch {
      return Err(MakeError("integrity_failure", "GITHUB_INVALID_JSON", "GitHub API returned malformed JSON", { url }));
    }
  }

  async GetRepository(owner: string, repo: string): Promise<Result<GitHubRepositoryInfo>> {
    const fetched = await this.FetchJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    if (!fetched.ok) {
      return fetched;
    }
    const parsed = GitHubRepositorySchema.safeParse(fetched.value.json);
    if (!parsed.success) {
      return Err(MakeError("integrity_failure", "GITHUB_SCHEMA_MISMATCH", "GitHub repository payload failed validation"));
    }
    return Ok({
      fullName: parsed.data.full_name,
      defaultBranch: parsed.data.default_branch,
      isPrivate: parsed.data.private,
      htmlUrl: parsed.data.html_url,
      rawDigest: fetched.value.rawDigest,
    });
  }

  async ListIssues(
    owner: string,
    repo: string,
    options: { readonly state?: "open" | "closed" | "all"; readonly maxPages?: number; readonly perPage?: number } = {},
  ): Promise<Result<{ readonly issues: readonly GitHubIssueSummary[]; readonly rawDigests: readonly Digest[] }>> {
    const state = options.state ?? "open";
    const maxPages = Math.min(Math.max(1, options.maxPages ?? 1), MAX_PAGES);
    const perPage = Math.min(Math.max(1, options.perPage ?? 50), MAX_PER_PAGE);
    const issues: GitHubIssueSummary[] = [];
    const rawDigests: Digest[] = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${state}&per_page=${String(perPage)}&page=${String(page)}`;
      const fetched = await this.FetchJson(path);
      if (!fetched.ok) {
        return fetched;
      }
      const parsed = z.array(GitHubIssueSchema).safeParse(fetched.value.json);
      if (!parsed.success) {
        return Err(MakeError("integrity_failure", "GITHUB_SCHEMA_MISMATCH", "GitHub issues payload failed validation"));
      }
      rawDigests.push(fetched.value.rawDigest);
      for (const item of parsed.data) {
        if (item.pull_request !== undefined) {
          continue;
        }
        issues.push({
          number: item.number,
          title: item.title,
          state: item.state,
          htmlUrl: item.html_url,
        });
      }
      if (parsed.data.length < perPage) {
        break;
      }
    }

    return Ok({ issues, rawDigests });
  }

  async ListPullRequests(
    owner: string,
    repo: string,
    options: { readonly state?: "open" | "closed" | "all"; readonly maxPages?: number; readonly perPage?: number } = {},
  ): Promise<Result<{ readonly pullRequests: readonly GitHubPullRequestSummary[]; readonly rawDigests: readonly Digest[] }>> {
    const state = options.state ?? "open";
    const maxPages = Math.min(Math.max(1, options.maxPages ?? 1), MAX_PAGES);
    const perPage = Math.min(Math.max(1, options.perPage ?? 50), MAX_PER_PAGE);
    const pullRequests: GitHubPullRequestSummary[] = [];
    const rawDigests: Digest[] = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}&per_page=${String(perPage)}&page=${String(page)}`;
      const fetched = await this.FetchJson(path);
      if (!fetched.ok) {
        return fetched;
      }
      const parsed = z.array(GitHubPullRequestSchema).safeParse(fetched.value.json);
      if (!parsed.success) {
        return Err(MakeError("integrity_failure", "GITHUB_SCHEMA_MISMATCH", "GitHub pull requests payload failed validation"));
      }
      rawDigests.push(fetched.value.rawDigest);
      for (const item of parsed.data) {
        pullRequests.push({
          number: item.number,
          title: item.title,
          state: item.state,
          htmlUrl: item.html_url,
          headRef: item.head.ref,
          headSha: item.head.sha,
          baseRef: item.base.ref,
          baseSha: item.base.sha,
        });
      }
      if (parsed.data.length < perPage) {
        break;
      }
    }

    return Ok({ pullRequests, rawDigests });
  }
}
