import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHA256Hex } from "../../src/state/index.ts";
import { BuildSourceSnapshot, GitHubClient, type FetchLike } from "../../src/tools/github/index.ts";
import { SonarQubeClient } from "../../src/tools/sonarqube/index.ts";

const tempDirs: string[] = [];

function CreateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function InitTempGitRepo(): { readonly repoDir: string; readonly commitSha: string } {
  const repoDir = CreateTempDir("rainbase-git-snap-");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Rainbase Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }), "utf8");
  writeFileSync(join(repoDir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }), "utf8");
  writeFileSync(join(repoDir, "index.ts"), "export const answer = 42;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "Initial fixture commit"], { cwd: repoDir, stdio: "ignore" });
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, commitSha };
}

function JsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SourceSnapshot builder", () => {
  it("produces deterministic digests for an exact commit SHA", () => {
    const { repoDir, commitSha } = InitTempGitRepo();

    const first = BuildSourceSnapshot({ repoDir, repository: "org/fixture", commitSha });
    const second = BuildSourceSnapshot({ repoDir, repository: "org/fixture", commitSha });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.value).toEqual(second.value);
    expect(first.value.commit).toBe(commitSha);
    expect(first.value.workingTreeDigest).toBeNull();
  });

  it("rejects mutable refs and short SHAs", () => {
    const { repoDir, commitSha } = InitTempGitRepo();

    const branchRef = BuildSourceSnapshot({ repoDir, repository: "org/fixture", commitSha: "main" });
    const headRef = BuildSourceSnapshot({ repoDir, repository: "org/fixture", commitSha: "HEAD" });
    const shortSha = BuildSourceSnapshot({ repoDir, repository: "org/fixture", commitSha: commitSha.slice(0, 12) });

    expect(branchRef.ok).toBe(false);
    expect(headRef.ok).toBe(false);
    expect(shortSha.ok).toBe(false);
    if (!branchRef.ok) {
      expect(branchRef.error.code).toBe("MUTABLE_OR_INVALID_COMMIT_REF");
    }
  });

  it("fails closed on dirty working tree unless includeWorkingTree is enabled", () => {
    const { repoDir, commitSha } = InitTempGitRepo();
    writeFileSync(join(repoDir, "index.ts"), "export const answer = 99;\n", "utf8");

    const rejected = BuildSourceSnapshot({ repoDir, repository: "org/fixture", commitSha });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe("DIRTY_WORKING_TREE");
    }

    const allowed = BuildSourceSnapshot({
      repoDir,
      repository: "org/fixture",
      commitSha,
      includeWorkingTree: true,
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.value.workingTreeDigest).not.toBeNull();
    }
  });
});

describe("GitHubClient", () => {
  it("reads repository metadata, filters pull requests from issues, and respects pagination caps", async () => {
    const seenUrls: string[] = [];
    const seenAuth: (string | null)[] = [];
    const mockFetch: FetchLike = (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get("authorization"));

      if (url.endsWith("/repos/org/app")) {
        return Promise.resolve(
          JsonResponse({
            full_name: "org/app",
            default_branch: "main",
            private: false,
            html_url: "https://github.com/org/app",
          }),
        );
      }
      if (url.includes("/issues?") && url.includes("page=1")) {
        return Promise.resolve(
          JsonResponse([
            { number: 1, title: "Bug one", state: "open", html_url: "https://github.com/org/app/issues/1" },
            {
              number: 2,
              title: "PR disguised as issue",
              state: "open",
              html_url: "https://github.com/org/app/pull/2",
              pull_request: { url: "https://api.github.com/repos/org/app/pulls/2" },
            },
          ]),
        );
      }
      if (url.includes("/issues?") && url.includes("page=2")) {
        return Promise.resolve(
          JsonResponse([
            { number: 3, title: "Bug two", state: "open", html_url: "https://github.com/org/app/issues/3" },
          ]),
        );
      }
      if (url.includes("/pulls?")) {
        return Promise.resolve(
          JsonResponse([
            {
              number: 2,
              node_id: "PR_kwDOexample2",
              title: "Fix bug",
              state: "open",
              html_url: "https://github.com/org/app/pull/2",
              head: { ref: "fix-bug", sha: "a".repeat(40) },
              base: { ref: "main", sha: "b".repeat(40) },
            },
          ]),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    };

    const client = new GitHubClient({ baseUrl: "https://api.github.test", token: "ghp_test", fetchFn: mockFetch });
    const repo = await client.GetRepository("org", "app");
    expect(repo.ok).toBe(true);
    if (repo.ok) {
      expect(repo.value.fullName).toBe("org/app");
      expect(repo.value.rawDigest.length).toBe(64);
    }

    const issues = await client.ListIssues("org", "app", { perPage: 2, maxPages: 2 });
    expect(issues.ok).toBe(true);
    if (issues.ok) {
      expect(issues.value.issues.map((i) => i.number)).toEqual([1, 3]);
      expect(issues.value.rawDigests.length).toBe(2);
    }

    const prs = await client.ListPullRequests("org", "app", { perPage: 10, maxPages: 1 });
    expect(prs.ok).toBe(true);
    if (prs.ok) {
      expect(prs.value.pullRequests[0]?.headSha).toBe("a".repeat(40));
    }

    expect(seenAuth.every((header) => header === "Bearer ghp_test")).toBe(true);
    expect(seenUrls.length).toBe(4);
  });

  it("classifies auth, rate-limit, transient server, and malformed JSON failures", async () => {
    const authClient = new GitHubClient({
      fetchFn: () => Promise.resolve(new Response("unauthorized", { status: 401 })),
    });
    const authRes = await authClient.GetRepository("org", "app");
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) {
      expect(authRes.error.category).toBe("authorization_violation");
    }

    const rateClient = new GitHubClient({
      fetchFn: () =>
        Promise.resolve(
          new Response("rate limited", {
            status: 403,
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000000" },
          }),
        ),
    });
    const rateRes = await rateClient.GetRepository("org", "app");
    expect(rateRes.ok).toBe(false);
    if (!rateRes.ok) {
      expect(rateRes.error.category).toBe("recoverable_external");
      expect(rateRes.error.code).toBe("GITHUB_RATE_LIMITED");
    }

    const serverClient = new GitHubClient({
      fetchFn: () => Promise.resolve(new Response("boom", { status: 503 })),
    });
    const serverRes = await serverClient.GetRepository("org", "app");
    expect(serverRes.ok).toBe(false);
    if (!serverRes.ok) {
      expect(serverRes.error.category).toBe("recoverable_external");
    }

    const badJsonClient = new GitHubClient({
      fetchFn: () => Promise.resolve(new Response("{not-json", { status: 200 })),
    });
    const badJsonRes = await badJsonClient.GetRepository("org", "app");
    expect(badJsonRes.ok).toBe(false);
    if (!badJsonRes.ok) {
      expect(badJsonRes.error.category).toBe("integrity_failure");
    }
  });
});

describe("SonarQubeClient", () => {
  it("fetches paginated issues with raw SHA-256 digests, quality gate status, and analyses", async () => {
    const page1Payload = {
      total: 2,
      p: 1,
      ps: 1,
      issues: [
        {
          key: "AX-1",
          rule: "typescript:S2871",
          severity: "MAJOR",
          component: "proj:src/a.ts",
          message: "Provide a compare function",
          status: "OPEN",
          line: 12,
          type: "BUG",
          effort: "5min",
        },
      ],
    };
    const page2Payload = {
      total: 2,
      p: 2,
      ps: 1,
      issues: [
        {
          key: "AX-2",
          rule: "typescript:S1854",
          severity: "MINOR",
          component: "proj:src/b.ts",
          message: "Remove useless assignment",
          status: "OPEN",
          line: 24,
        },
      ],
    };

    const mockFetch: FetchLike = (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/issues/search") && url.includes("p=1")) {
        return Promise.resolve(JsonResponse(page1Payload));
      }
      if (url.includes("/api/issues/search") && url.includes("p=2")) {
        return Promise.resolve(JsonResponse(page2Payload));
      }
      if (url.includes("/api/qualitygates/project_status")) {
        return Promise.resolve(
          JsonResponse({
            projectStatus: {
              status: "ERROR",
              conditions: [
                { status: "ERROR", metricKey: "new_bugs", actualValue: "1", errorThreshold: "0" },
              ],
            },
          }),
        );
      }
      if (url.includes("/api/project_analyses/search")) {
        return Promise.resolve(
          JsonResponse({
            analyses: [
              { key: "AN-1", date: "2026-01-01T00:00:00+0000", projectVersion: "0.1.0", revision: "c".repeat(40) },
            ],
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    };

    const client = new SonarQubeClient({
      baseUrl: "https://sonar.test",
      token: "squ_test",
      organization: "org",
      fetchFn: mockFetch,
    });

    const issues = await client.SearchIssues("org_proj", { branch: "main", pageSize: 1, maxPages: 2 });
    expect(issues.ok).toBe(true);
    if (issues.ok) {
      expect(issues.value.total).toBe(2);
      expect(issues.value.issues.map((i) => i.key)).toEqual(["AX-1", "AX-2"]);
      expect(issues.value.rawPages.length).toBe(2);
      expect(issues.value.rawPages[0]?.digest).toBe(SHA256Hex(JSON.stringify(page1Payload)));
    }

    const gate = await client.GetQualityGateStatus("org_proj", { analysisId: "AN-1" });
    expect(gate.ok).toBe(true);
    if (gate.ok) {
      expect(gate.value.status).toBe("ERROR");
      expect(gate.value.conditions[0]?.metricKey).toBe("new_bugs");
      expect(gate.value.rawDigest).toBe(SHA256Hex(gate.value.rawJson));
    }

    const analyses = await client.ListAnalyses("org_proj", { branch: "main" });
    expect(analyses.ok).toBe(true);
    if (analyses.ok) {
      expect(analyses.value.analyses[0]?.analysisId).toBe("AN-1");
      expect(analyses.value.analyses[0]?.revision).toBe("c".repeat(40));
    }
  });

  it("classifies auth, transient, and schema mismatch errors", async () => {
    const authClient = new SonarQubeClient({ fetchFn: () => Promise.resolve(new Response("denied", { status: 403 })) });
    const authRes = await authClient.SearchIssues("org_proj");
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) {
      expect(authRes.error.category).toBe("authorization_violation");
    }

    const retryClient = new SonarQubeClient({ fetchFn: () => Promise.resolve(new Response("busy", { status: 429 })) });
    const retryRes = await retryClient.GetQualityGateStatus("org_proj");
    expect(retryRes.ok).toBe(false);
    if (!retryRes.ok) {
      expect(retryRes.error.category).toBe("recoverable_external");
    }

    const badSchemaClient = new SonarQubeClient({
      fetchFn: () => Promise.resolve(JsonResponse({ unexpected: true })),
    });
    const badSchemaRes = await badSchemaClient.ListAnalyses("org_proj");
    expect(badSchemaRes.ok).toBe(false);
    if (!badSchemaRes.ok) {
      expect(badSchemaRes.error.category).toBe("integrity_failure");
      expect(badSchemaRes.error.code).toBe("SONARQUBE_SCHEMA_MISMATCH");
    }
  });
});
