import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { CheckedAdd, Err, MakeError, Ok, type Result } from "../../state/index.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ProviderRoute {
  readonly method: "GET" | "POST";
  readonly pathPrefix: string;
}

export interface ProviderGatewayConfig {
  readonly socketPath: string;
  readonly upstreamOrigin: string;
  readonly routes: readonly ProviderRoute[];
  readonly credentialEnvName: string;
  readonly maxRequests: number;
  readonly maxRequestBytes: number;
  readonly upstreamTimeoutMs: number;
  readonly fetchFn?: FetchLike;
}

export interface ProviderGatewayStats {
  readonly forwarded: number;
  readonly denied: number;
}

const SOCKET_DIR_MODE = 0o700;
const SOCKET_MODE = 0o600;
const HTTP_FORBIDDEN = 403;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_BAD_GATEWAY = 502;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const CREDENTIAL_ENV_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
const FORWARDED_REQUEST_HEADERS: readonly string[] = ["content-type", "accept", "openai-beta", "anthropic-version", "anthropic-beta"];
const FORWARDED_RESPONSE_HEADERS: readonly string[] = ["content-type", "cache-control", "x-request-id", "retry-after"];

function ValidateConfig(config: ProviderGatewayConfig): Result<URL> {
  let origin: URL;
  try {
    origin = new URL(config.upstreamOrigin);
  } catch {
    return Err(MakeError("invalid_input", "INVALID_UPSTREAM_ORIGIN", "Provider upstream origin is not a URL"));
  }
  const loopback = LOOPBACK_HOSTS.has(origin.hostname);
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback)) {
    return Err(MakeError("invalid_input", "INSECURE_UPSTREAM_ORIGIN", "Provider upstream must use https"));
  }
  if (origin.pathname !== "/" || origin.search !== "" || origin.username !== "" || origin.password !== "") {
    return Err(MakeError("invalid_input", "INVALID_UPSTREAM_ORIGIN", "Provider upstream must be a bare origin"));
  }
  if (!CREDENTIAL_ENV_PATTERN.test(config.credentialEnvName)) {
    return Err(MakeError("invalid_input", "INVALID_CREDENTIAL_ENV_NAME", "Credential environment variable name is invalid"));
  }
  if (config.routes.length === 0 || config.routes.some((route) => !route.pathPrefix.startsWith("/") || route.pathPrefix.startsWith("//"))) {
    return Err(MakeError("invalid_input", "INVALID_PROVIDER_ROUTES", "Provider routes must be absolute path prefixes"));
  }
  for (const [value, field] of [
    [config.maxRequests, "maxRequests"],
    [config.maxRequestBytes, "maxRequestBytes"],
    [config.upstreamTimeoutMs, "upstreamTimeoutMs"],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      return Err(MakeError("invalid_input", "INVALID_GATEWAY_LIMIT", `${field} must be a positive safe integer`));
    }
  }
  return Ok(origin);
}

const AMBIGUOUS_PATH_PATTERN = /%2e|%2f|%5c|\\/i;

function RouteAllowed(routes: readonly ProviderRoute[], method: string, pathname: string): boolean {
  return routes.some((route) => route.method === method && (pathname === route.pathPrefix || pathname.startsWith(`${route.pathPrefix}/`)));
}

function ResolveTarget(rawPath: string, origin: URL): URL | null {
  if (!rawPath.startsWith("/") || rawPath.startsWith("//") || AMBIGUOUS_PATH_PATTERN.test(rawPath)) {
    return null;
  }
  const target = new URL(rawPath, origin);
  const rawPathname = rawPath.split("?")[0] ?? "";
  if (target.origin !== origin.origin || target.pathname !== rawPathname) {
    return null;
  }
  return target;
}

function Reject(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { code, source: "rainbase-provider-gateway" } }));
}

async function ReadBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const next = CheckedAdd(total, buffer.byteLength, "providerRequestBytes");
    if (!next.ok || next.value > maxBytes) {
      return null;
    }
    total = next.value;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export class ProviderGateway {
  private readonly config: ProviderGatewayConfig;
  private readonly fetchFn: FetchLike;
  private server: Server | null = null;
  private forwarded = 0;
  private denied = 0;

  constructor(config: ProviderGatewayConfig) {
    this.config = config;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  Stats(): ProviderGatewayStats {
    return { forwarded: this.forwarded, denied: this.denied };
  }

  async Start(): Promise<Result<void>> {
    if (this.server !== null) {
      return Err(MakeError("invalid_input", "GATEWAY_ALREADY_STARTED", "Provider gateway is already running"));
    }
    const origin = ValidateConfig(this.config);
    if (!origin.ok) {
      return origin;
    }
    const credential = process.env[this.config.credentialEnvName];
    if (credential === undefined || credential.trim().length === 0) {
      return Err(
        MakeError("invalid_input", "MISSING_PROVIDER_CREDENTIAL", `Environment variable ${this.config.credentialEnvName} is not set`),
      );
    }
    const socketDir = dirname(this.config.socketPath);
    mkdirSync(socketDir, { recursive: true, mode: SOCKET_DIR_MODE });
    chmodSync(socketDir, SOCKET_DIR_MODE);
    if (existsSync(this.config.socketPath)) {
      return Err(MakeError("invalid_input", "GATEWAY_SOCKET_EXISTS", "Provider gateway socket path is already in use"));
    }
    const server = createServer((request, response) => {
      this.Handle(request, response, origin.value, credential).catch((error: unknown) => {
        if (!response.headersSent) {
          Reject(response, HTTP_BAD_GATEWAY, "GATEWAY_FAILURE");
        } else {
          response.destroy(error instanceof Error ? error : undefined);
        }
      });
    });
    const listening = await new Promise<Result<void>>((resolveListen) => {
      server.once("error", (error) => {
        resolveListen(Err(MakeError("recoverable_external", "GATEWAY_LISTEN_FAILED", error.message)));
      });
      server.listen(this.config.socketPath, () => {
        resolveListen(Ok(undefined));
      });
    });
    if (!listening.ok) {
      return listening;
    }
    chmodSync(this.config.socketPath, SOCKET_MODE);
    this.server = server;
    return Ok(undefined);
  }

  async Stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    }
    rmSync(this.config.socketPath, { force: true });
  }

  private Deny(response: ServerResponse, status: number, code: string): void {
    this.denied += 1;
    Reject(response, status, code);
  }

  private async Handle(request: IncomingMessage, response: ServerResponse, origin: URL, credential: string): Promise<void> {
    const method = request.method ?? "";
    const target = ResolveTarget(request.url ?? "", origin);
    if (target === null || !RouteAllowed(this.config.routes, method, target.pathname)) {
      this.Deny(response, HTTP_FORBIDDEN, "ROUTE_NOT_ALLOWED");
      return;
    }
    if (this.forwarded >= this.config.maxRequests) {
      this.Deny(response, HTTP_TOO_MANY_REQUESTS, "REQUEST_BUDGET_EXHAUSTED");
      return;
    }
    const body = method === "POST" ? await ReadBody(request, this.config.maxRequestBytes) : Buffer.alloc(0);
    if (body === null) {
      this.Deny(response, HTTP_PAYLOAD_TOO_LARGE, "REQUEST_TOO_LARGE");
      return;
    }
    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === "string") {
        headers.set(name, value);
      }
    }
    headers.set("authorization", `Bearer ${credential}`);
    this.forwarded += 1;
    let upstream: Response;
    try {
      upstream = await this.fetchFn(target, {
        method,
        headers,
        ...(method === "POST" ? { body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch {
      Reject(response, HTTP_BAD_GATEWAY, "UPSTREAM_UNREACHABLE");
      return;
    }
    const responseHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) {
        responseHeaders[name] = value;
      }
    }
    response.writeHead(upstream.status, responseHeaders);
    if (upstream.body === null) {
      response.end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on("error", (error) => {
      response.destroy(error);
    });
    stream.pipe(response);
  }
}
