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
  node_id: z.string().min(1),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  body: z.string().nullable().optional(),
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

const GitHubReadyForReviewSchema = z.object({
  data: z.object({
    markPullRequestReadyForReview: z.object({
      pullRequest: z.object({ id: z.string().min(1), isDraft: z.boolean() }),
    }),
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
  readonly nodeId: string;
  readonly title: string;
  readonly state: string;
  readonly draft: boolean;
  readonly htmlUrl: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

export function StripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "/") {
    end -= 1;
  }
  return value.slice(0, end);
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
    this.baseUrl = StripTrailingSlashes(options.baseUrl ?? DEFAULT_GITHUB_API_URL);
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private FetchJson(path: string): Promise<Result<{ readonly json: unknown; readonly rawDigest: Digest }>> {
    return this.RequestJson("GET", path, undefined);
  }

  private async RequestJson(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body: unknown,
  ): Promise<Result<{ readonly json: unknown; readonly rawDigest: Digest }>> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "rainbase-github-client",
    };
    if (this.token !== undefined && this.token.trim().length > 0) {
      headers["authorization"] = `Bearer ${this.token}`;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error: unknown) {
      return Err(
        MakeError(method === "GET" ? "recoverable_external" : "unknown_external", "GITHUB_NETWORK_ERROR", "GitHub API request failed", {
          url,
          method,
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
    options: {
      readonly state?: "open" | "closed" | "all";
      readonly maxPages?: number;
      readonly perPage?: number;
      readonly head?: string;
    } = {},
  ): Promise<Result<{ readonly pullRequests: readonly GitHubPullRequestSummary[]; readonly rawDigests: readonly Digest[] }>> {
    const state = options.state ?? "open";
    const maxPages = Math.min(Math.max(1, options.maxPages ?? 1), MAX_PAGES);
    const perPage = Math.min(Math.max(1, options.perPage ?? 50), MAX_PER_PAGE);
    const pullRequests: GitHubPullRequestSummary[] = [];
    const rawDigests: Digest[] = [];

    for (let page = 1; page <= maxPages; page += 1) {
      const headFilter = options.head !== undefined ? `&head=${encodeURIComponent(options.head)}` : "";
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}${headFilter}&per_page=${String(perPage)}&page=${String(page)}`;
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
          nodeId: item.node_id,
          title: item.title,
          state: item.state,
          draft: item.draft ?? false,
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

  private ParsePullRequest(json: unknown): Result<GitHubPullRequestSummary> {
    const parsed = GitHubPullRequestSchema.safeParse(json);
    if (!parsed.success) {
      return Err(MakeError("integrity_failure", "GITHUB_SCHEMA_MISMATCH", "GitHub pull request payload failed validation"));
    }
    return Ok({
      number: parsed.data.number,
      nodeId: parsed.data.node_id,
      title: parsed.data.title,
      state: parsed.data.state,
      draft: parsed.data.draft ?? false,
      htmlUrl: parsed.data.html_url,
      headRef: parsed.data.head.ref,
      headSha: parsed.data.head.sha,
      baseRef: parsed.data.base.ref,
      baseSha: parsed.data.base.sha,
    });
  }

  async CreateDraftPullRequest(
    owner: string,
    repo: string,
    input: { readonly title: string; readonly head: string; readonly base: string; readonly body: string },
  ): Promise<Result<GitHubPullRequestSummary>> {
    const sent = await this.RequestJson("POST", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body,
      draft: true,
      maintainer_can_modify: false,
    });
    return sent.ok ? this.ParsePullRequest(sent.value.json) : sent;
  }

  async UpdatePullRequestText(
    owner: string,
    repo: string,
    pullNumber: number,
    input: { readonly title: string; readonly body: string },
  ): Promise<Result<GitHubPullRequestSummary>> {
    const sent = await this.RequestJson(
      "PATCH",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${String(pullNumber)}`,
      { title: input.title, body: input.body },
    );
    return sent.ok ? this.ParsePullRequest(sent.value.json) : sent;
  }

  async MarkReadyForReview(pullRequestNodeId: string): Promise<Result<{ readonly draft: boolean }>> {
    const sent = await this.RequestJson("POST", "/graphql", {
      query:
        "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id isDraft } } }",
      variables: { id: pullRequestNodeId },
    });
    if (!sent.ok) {
      return sent;
    }
    const parsed = GitHubReadyForReviewSchema.safeParse(sent.value.json);
    if (!parsed.success) {
      return Err(MakeError("unknown_external", "GITHUB_GRAPHQL_UNEXPECTED", "GitHub did not confirm the ready-for-review change"));
    }
    if (parsed.data.data.markPullRequestReadyForReview.pullRequest.id !== pullRequestNodeId) {
      return Err(MakeError("integrity_failure", "GITHUB_GRAPHQL_WRONG_PULL_REQUEST", "GitHub confirmed a different pull request"));
    }
    return Ok({ draft: parsed.data.data.markPullRequestReadyForReview.pullRequest.isDraft });
  }
}
