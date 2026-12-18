import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Err, MakeError, Ok, SHA256Hex, type Digest, type Result } from "../../state/index.ts";

const DEFAULT_JAVA_BIN = "java";
const DEFAULT_WORKERS = 2;
const DEFAULT_MEMORY_MB = 512;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export type FormalBackend = "tlc" | "apalache";
export type FormalVerificationOutcome = "pass" | "fail" | "inconclusive" | "invalid";

export interface TlcRunRequest {
  readonly backend: FormalBackend;
  readonly tlcJarPath: string;
  readonly specPath: string;
  readonly cfgPath: string;
  readonly expectedSpecDigest: Digest;
  readonly expectedCfgDigest: Digest;
  readonly sourceDigest: Digest;
  readonly propertyIds: readonly string[];
  readonly constants?: Readonly<Record<string, string>>;
  readonly workers?: number;
  readonly memoryMb?: number;
  readonly timeoutMs?: number;
  readonly checkDeadlock?: boolean;
  readonly javaBin?: string;
}

export interface TlcRunResult {
  readonly outcome: FormalVerificationOutcome;
  readonly tlcVersion: string | null;
  readonly specDigest: Digest;
  readonly cfgDigest: Digest;
  readonly sourceDigest: Digest;
  readonly propertyIds: readonly string[];
  readonly args: readonly string[];
  readonly constants: Readonly<Record<string, string>>;
  readonly bounds: {
    readonly workers: number;
    readonly memoryMb: number;
    readonly timeoutMs: number;
  };
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly rawOutputDigest: Digest;
  readonly counterexampleText: string | null;
  readonly counterexampleDigest: Digest | null;
  readonly reason: string;
}

function ExtractTlcVersion(output: string): string | null {
  const match = /TLC2 Version\s+([^\r\n]+)/.exec(output);
  return match?.[1]?.trim() ?? null;
}

function ExtractCounterexample(output: string): string | null {
  const markerIndex = output.indexOf("Error: The behavior up to this point is:");
  if (markerIndex >= 0) {
    return output.slice(markerIndex).trim();
  }
  const deadlockIndex = output.indexOf("Error: Deadlock reached.");
  if (deadlockIndex >= 0) {
    return output.slice(deadlockIndex).trim();
  }
  const invariantIndex = output.indexOf("Error: Invariant ");
  if (invariantIndex >= 0) {
    return output.slice(invariantIndex).trim();
  }
  return null;
}

export function ClassifyTlcOutput(input: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
}): {
  readonly outcome: FormalVerificationOutcome;
  readonly counterexampleText: string | null;
  readonly reason: string;
} {
  const combined = `${input.stdout}\n${input.stderr}`;

  if (input.timedOut) {
    return {
      outcome: "inconclusive",
      counterexampleText: null,
      reason: "TLC execution exceeded configured wall-time bound",
    };
  }
  if (combined.includes("OutOfMemoryError")) {
    return {
      outcome: "inconclusive",
      counterexampleText: null,
      reason: "TLC exhausted configured JVM memory bound",
    };
  }
  if (
    input.exitCode === 0 &&
    combined.includes("Model checking completed. No error has been found.")
  ) {
    return {
      outcome: "pass",
      counterexampleText: null,
      reason: "TLC completed bounded state exploration with zero violations",
    };
  }

  const counterexampleText = ExtractCounterexample(combined);
  if (counterexampleText !== null) {
    return {
      outcome: "fail",
      counterexampleText,
      reason: "TLC discovered a specification violation with a concrete counterexample trace",
    };
  }

  return {
    outcome: "inconclusive",
    counterexampleText: null,
    reason: `TLC terminated without complete proof or counterexample (exitCode=${String(input.exitCode)})`,
  };
}

export class TlcRunner {
  async Run(request: TlcRunRequest): Promise<Result<TlcRunResult>> {
    if (request.backend === "apalache") {
      return Err(
        MakeError(
          "invalid_input",
          "UNSUPPORTED_VERIFICATION_BACKEND",
          "Apalache backend is not supported in v0; use the TLC backend",
          { backend: request.backend },
        ),
      );
    }

    const jarPath = resolve(request.tlcJarPath);
    const specPath = resolve(request.specPath);
    const cfgPath = resolve(request.cfgPath);
    const workers = Math.max(1, request.workers ?? DEFAULT_WORKERS);
    const memoryMb = Math.max(128, request.memoryMb ?? DEFAULT_MEMORY_MB);
    const timeoutMs = Math.max(500, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const constants = request.constants ?? {};

    if (!existsSync(jarPath) || !existsSync(specPath) || !existsSync(cfgPath)) {
      const missingReason = "Required TLC jar, specification file, or configuration file is missing";
      return Ok({
        outcome: "invalid",
        tlcVersion: null,
        specDigest: request.expectedSpecDigest,
        cfgDigest: request.expectedCfgDigest,
        sourceDigest: request.sourceDigest,
        propertyIds: [...request.propertyIds],
        args: [],
        constants,
        bounds: { workers, memoryMb, timeoutMs },
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdout: "",
        stderr: missingReason,
        rawOutputDigest: SHA256Hex(missingReason),
        counterexampleText: null,
        counterexampleDigest: null,
        reason: missingReason,
      });
    }

    const actualSpecDigest = SHA256Hex(readFileSync(specPath));
    const actualCfgDigest = SHA256Hex(readFileSync(cfgPath));
    if (actualSpecDigest !== request.expectedSpecDigest || actualCfgDigest !== request.expectedCfgDigest) {
      const mismatchReason = "Specification or configuration file digest does not match expected immutable artifact digest";
      return Ok({
        outcome: "invalid",
        tlcVersion: null,
        specDigest: actualSpecDigest,
        cfgDigest: actualCfgDigest,
        sourceDigest: request.sourceDigest,
        propertyIds: [...request.propertyIds],
        args: [],
        constants,
        bounds: { workers, memoryMb, timeoutMs },
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdout: "",
        stderr: mismatchReason,
        rawOutputDigest: SHA256Hex(mismatchReason),
        counterexampleText: null,
        counterexampleDigest: null,
        reason: mismatchReason,
      });
    }

    const metaDir = mkdtempSync(join(tmpdir(), "rainbase-tlc-meta-"));
    const javaBin = request.javaBin ?? DEFAULT_JAVA_BIN;
    const args: string[] = [
      `-Xmx${String(memoryMb)}m`,
      "-XX:+UseParallelGC",
      "-cp",
      jarPath,
      "tlc2.TLC",
      "-workers",
      String(workers),
      "-metadir",
      metaDir,
      "-config",
      cfgPath,
    ];
    if (request.checkDeadlock === false) {
      args.push("-deadlock");
    }
    args.push(specPath);

    const startedAt = performance.now();
    try {
      const execution = await new Promise<{
        readonly stdout: string;
        readonly stderr: string;
        readonly exitCode: number;
        readonly timedOut: boolean;
      }>((resolveRun) => {
        execFile(
          javaBin,
          args,
          {
            encoding: "utf8",
            timeout: timeoutMs,
            maxBuffer: MAX_OUTPUT_BYTES,
            killSignal: "SIGKILL",
          },
          (error, stdout, stderr) => {
            if (error === null) {
              resolveRun({ stdout, stderr, exitCode: 0, timedOut: false });
              return;
            }
            const errWithMeta = error as NodeJS.ErrnoException & {
              readonly killed?: boolean;
              readonly signal?: string | null;
              readonly code?: number | string;
            };
            const timedOut = errWithMeta.killed === true || errWithMeta.signal === "SIGKILL";
            const exitCode = typeof errWithMeta.code === "number" ? errWithMeta.code : 1;
            resolveRun({ stdout, stderr, exitCode, timedOut });
          },
        );
      });

      const durationMs = Math.round(performance.now() - startedAt);
      const classification = ClassifyTlcOutput(execution);
      const rawOutputDigest = SHA256Hex(`${execution.stdout}\n---STDERR---\n${execution.stderr}`);

      return Ok({
        outcome: classification.outcome,
        tlcVersion: ExtractTlcVersion(execution.stdout),
        specDigest: actualSpecDigest,
        cfgDigest: actualCfgDigest,
        sourceDigest: request.sourceDigest,
        propertyIds: [...request.propertyIds],
        args,
        constants,
        bounds: { workers, memoryMb, timeoutMs },
        exitCode: execution.exitCode,
        timedOut: execution.timedOut,
        durationMs,
        stdout: execution.stdout,
        stderr: execution.stderr,
        rawOutputDigest,
        counterexampleText: classification.counterexampleText,
        counterexampleDigest:
          classification.counterexampleText !== null ? SHA256Hex(classification.counterexampleText) : null,
        reason: classification.reason,
      });
    } finally {
      rmSync(metaDir, { recursive: true, force: true });
    }
  }
}
