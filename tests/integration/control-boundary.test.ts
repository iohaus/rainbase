import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ControlClient } from "../../src/client/control-client.ts";
import { DEFAULT_RUNTIME, RainbaseHost } from "../../src/host/rainbase-host.ts";
import type { Result } from "../../src/state/index.ts";
import { HOST_OPERATOR } from "../support/host-fixtures.ts";
import { ScopeOf, type TestScope } from "../support/test-scope.ts";

const AUTH_TOKEN = "boundary-token";

function Must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

async function StartHost(scope: TestScope): Promise<RainbaseHost> {
  const host = Must(
    await RainbaseHost.Start({ dataDir: scope.DataDir("rainbase-boundary-"), authToken: AUTH_TOKEN, scheduling: "manual", runtime: { ...DEFAULT_RUNTIME, shutdownGraceMs: 50 } }),
  );
  scope.Defer(() => host.Close());
  return host;
}

const ResponseSchema = z.object({
  ok: z.boolean(),
  error: z.object({ code: z.string(), details: z.object({ issues: z.array(z.string()).optional() }).optional() }).optional(),
});

function RawPost(socketPath: string, body: string, headers: Readonly<Record<string, string>>): Promise<{ readonly status: number; readonly body: z.infer<typeof ResponseSchema> }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: "/control", method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on("end", () => {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve({ status: res.statusCode ?? 0, body: ResponseSchema.parse(parsed) });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe.concurrent("Control boundary", { timeout: 30_000 }, () => {
  it("rejects a request that does not match the protocol before it reaches the coordinator", async (context) => {
    const host = await StartHost(ScopeOf(context));
    const headers = { authorization: `Bearer ${AUTH_TOKEN}`, "x-rainbase-actor-id": HOST_OPERATOR.actorId };
    const malformed = await RawPost(host.socketPath, JSON.stringify({ action: "mission.pause", payload: { missionId: "../m", extra: 1 } }), headers);
    expect(malformed.status).toBe(400);
    expect(malformed.body.error?.code).toBe("INVALID_CONTROL_REQUEST");
    expect(malformed.body.error?.details?.issues?.length).toBeGreaterThan(0);
    const listed = await new ControlClient({ socketPath: host.socketPath, authToken: AUTH_TOKEN, actorId: HOST_OPERATOR.actorId }).Send<readonly unknown[]>({ action: "mission.list" });
    expect(listed.ok && listed.data).toEqual([]);
  });
});
