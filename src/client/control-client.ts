import { request as httpRequest } from "node:http";
import type { ControlRequest, ControlResponse } from "../host/control-protocol.ts";

export interface ControlClientOptions {
  readonly socketPath: string;
  readonly authToken: string;
  readonly actorId: string;
  readonly timeoutMs?: number;
}

const DEFAULT_CLIENT_TIMEOUT_MS = 10_000;

export class ControlClient {
  private readonly socketPath: string;
  private readonly authToken: string;
  private readonly actorId: string;
  private readonly timeoutMs: number;

  constructor(options: ControlClientOptions) {
    this.socketPath = options.socketPath;
    this.authToken = options.authToken;
    this.actorId = options.actorId;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
  }

  Send<T>(payload: ControlRequest): Promise<ControlResponse<T>> {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    return new Promise<ControlResponse<T>>((resolvePromise, rejectPromise) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          path: "/control",
          method: "POST",
          timeout: this.timeoutMs,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-length": String(body.byteLength),
            authorization: `Bearer ${this.authToken}`,
            "x-rainbase-actor-id": this.actorId,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ControlResponse<T>;
              resolvePromise(parsed);
            } catch (error: unknown) {
              rejectPromise(error instanceof Error ? error : new Error("Invalid JSON response"));
            }
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error("Control boundary request timed out"));
      });
      req.on("error", rejectPromise);
      req.write(body);
      req.end();
    });
  }
}
