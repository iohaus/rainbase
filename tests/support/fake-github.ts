import { execFileSync } from "node:child_process";
import { GitHubClient } from "../../src/tools/github/index.ts";

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

function Git(dir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
}

export interface FakePull {
  number: number;
  node_id: string;
  title: string;
  body: string;
  state: string;
  draft: boolean;
  head: { ref: string; sha: string };
}

export class FakeGitHub {
  readonly requests: { readonly method: string; readonly path: string }[] = [];
  readonly pulls: FakePull[] = [];
  dropNextCreateResponse = false;
  createStatus: number | null = null;
  createAsReady = false;
  graphqlKeepsDraft = false;
  graphqlConfirmsId: string | null = null;
  private readonly bareDir: string;

  constructor(bareDir: string) {
    this.bareDir = bareDir;
  }

  Client(): GitHubClient {
    return new GitHubClient({ baseUrl: "https://api.github.test", token: "ghs_test", fetchFn: (input, init) => this.Handle(String(input), init) });
  }

  private Json(status: number, body: unknown): Promise<Response> {
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  }

  private Render(pull: FakePull): unknown {
    return {
      number: pull.number,
      node_id: pull.node_id,
      title: pull.title,
      body: pull.body,
      state: pull.state,
      draft: pull.draft,
      html_url: `https://github.test/example/target/pull/${String(pull.number)}`,
      head: pull.head,
      base: { ref: "main", sha: "a".repeat(40) },
    };
  }

  private Handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    this.requests.push({ method, path: parsed.pathname });
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (method === "GET" && parsed.pathname === "/repos/example/target/pulls") {
      const head = parsed.searchParams.get("head") ?? "";
      const matching = this.pulls.filter((pull) => pull.state === "open" && `example:${pull.head.ref}` === head);
      return this.Json(200, matching.map((pull) => this.Render(pull)));
    }
    if (method === "POST" && parsed.pathname === "/repos/example/target/pulls") {
      if (this.createStatus !== null) {
        return this.Json(this.createStatus, { message: "create refused" });
      }
      const ref = String(body["head"]);
      const sha = Git(this.bareDir, ["rev-parse", `refs/heads/${ref}`]);
      const pull: FakePull = { number: this.pulls.length + 1, node_id: `PR_node_${String(this.pulls.length + 1)}`, title: String(body["title"]), body: String(body["body"]), state: "open", draft: body["draft"] === true && !this.createAsReady, head: { ref, sha } };
      this.pulls.push(pull);
      if (this.dropNextCreateResponse) {
        this.dropNextCreateResponse = false;
        return Promise.reject(new Error("connection reset after request was sent"));
      }
      return this.Json(201, this.Render(pull));
    }
    const patch = /^\/repos\/example\/target\/pulls\/(\d+)$/.exec(parsed.pathname);
    if (method === "PATCH" && patch !== null) {
      const pull = this.pulls.find((candidate) => candidate.number === Number(patch[1]));
      if (pull === undefined) return this.Json(404, {});
      pull.title = String(body["title"]);
      pull.body = String(body["body"]);
      return this.Json(200, this.Render(pull));
    }
    if (method === "POST" && parsed.pathname === "/graphql") {
      const variables = body["variables"] as { readonly id: string };
      const pull = this.pulls.find((candidate) => candidate.node_id === variables.id);
      if (pull === undefined) return this.Json(200, { errors: [{ message: "not found" }] });
      pull.draft = this.graphqlKeepsDraft;
      return this.Json(200, { data: { markPullRequestReadyForReview: { pullRequest: { id: this.graphqlConfirmsId ?? pull.node_id, isDraft: pull.draft } } } });
    }
    return this.Json(404, { message: "Not Found" });
  }
}

