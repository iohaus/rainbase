import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Err, MakeError, Ok, SHA256Hex, type Digest, type Result } from "../../state/index.ts";

const DEFAULT_RUNTIME_BIN = "podman";
const DEFAULT_CPU_LIMIT = 1;
const DEFAULT_MEMORY_MB = 512;
const DEFAULT_PIDS_LIMIT = 128;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_NON_ROOT_USER = "65534:65534";

export interface IsolatedCommandRequest {
  readonly imageRef: string;
  readonly sourceSnapshotDir: string;
  readonly command: readonly string[];
  readonly workingSubdir?: string;
  readonly readOnlyCacheDir?: string;
  readonly cpuLimit?: number;
  readonly memoryMb?: number;
  readonly pidsLimit?: number;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly allowNetwork?: boolean;
}

export interface IsolatedCommandOutcome {
  readonly containerName: string;
  readonly imageRef: string;
  readonly imageDigest: string | null;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutDigest: Digest;
  readonly stderrDigest: Digest;
  readonly commandArgs: readonly string[];
}

export interface ContainerArgSpec {
  readonly runtimeBin?: string;
  readonly containerName: string;
  readonly imageRef: string;
  readonly sourceSnapshotDir: string;
  readonly scratchWorkspaceDir: string;
  readonly readOnlyCacheDir?: string;
  readonly workingDir: string;
  readonly cpuLimit: number;
  readonly memoryMb: number;
  readonly pidsLimit: number;
  readonly allowNetwork: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly command: readonly string[];
}

export interface HardeningSpec {
  readonly runtimeBin?: string;
  readonly containerName: string;
  readonly cpuLimit: number;
  readonly memoryMb: number;
  readonly pidsLimit: number;
}

export function BuildHardeningFlags(spec: HardeningSpec): readonly string[] {
  return [
    "run",
    "--rm",
    "--name",
    spec.containerName,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...(spec.runtimeBin === undefined || spec.runtimeBin === "podman"
      ? ["--userns=keep-id:uid=65534,gid=65534"]
      : []),
    "--user",
    DEFAULT_NON_ROOT_USER,
    "--cpus",
    String(spec.cpuLimit),
    "--memory",
    `${String(spec.memoryMb)}m`,
    "--pids-limit",
    String(spec.pidsLimit),
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
  ];
}

export function BuildHardenedContainerArgs(spec: ContainerArgSpec): readonly string[] {
  const args: string[] = [
    ...BuildHardeningFlags(spec),
    "--network",
    spec.allowNetwork ? "bridge" : "none",
    "-v",
    `${spec.sourceSnapshotDir}:/source:ro`,
    "-v",
    `${spec.scratchWorkspaceDir}:/workspace:rw`,
    "-w",
    spec.workingDir,
  ];

  if (spec.readOnlyCacheDir !== undefined) {
    args.push("-v", `${spec.readOnlyCacheDir}:/cache:ro`);
  }

  for (const key of Object.keys(spec.env).sort((left, right) => left.localeCompare(right))) {
    const value = spec.env[key];
    if (value !== undefined) {
      args.push("-e", `${key}=${value}`);
    }
  }

  args.push(spec.imageRef, ...spec.command);
  return args;
}

export class IsolatedCommandRunner {
  private readonly runtimeBin: string;

  constructor(runtimeBin = DEFAULT_RUNTIME_BIN) {
    this.runtimeBin = runtimeBin;
  }

  private InspectImageDigest(imageRef: string): string | null {
    try {
      const output = execFileSync(this.runtimeBin, ["image", "inspect", "--format", "{{.Id}}", imageRef], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      return output.length > 0 ? output : null;
    } catch {
      return null;
    }
  }

  private ForceRemoveContainer(containerName: string): void {
    try {
      execFileSync(this.runtimeBin, ["rm", "-f", "-t", "0", containerName], {
        timeout: 10_000,
        stdio: "ignore",
      });
    } catch {
      return;
    }
  }

  async Run(request: IsolatedCommandRequest): Promise<Result<IsolatedCommandOutcome>> {
    if (request.command.length === 0) {
      return Err(MakeError("invalid_input", "EMPTY_CONTAINER_COMMAND", "Isolated command cannot be empty"));
    }
    const resolvedSource = resolve(request.sourceSnapshotDir);
    if (!existsSync(resolvedSource)) {
      return Err(
        MakeError("invalid_input", "MISSING_SOURCE_SNAPSHOT_DIR", `Source snapshot directory does not exist: ${resolvedSource}`),
      );
    }

    const cpuLimit = Math.max(0.25, request.cpuLimit ?? DEFAULT_CPU_LIMIT);
    const memoryMb = Math.max(64, request.memoryMb ?? DEFAULT_MEMORY_MB);
    const pidsLimit = Math.max(16, request.pidsLimit ?? DEFAULT_PIDS_LIMIT);
    const timeoutMs = Math.max(500, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const allowNetwork = request.allowNetwork ?? false;
    const workingDir =
      request.workingSubdir !== undefined && request.workingSubdir.trim().length > 0
        ? `/workspace/${request.workingSubdir.replace(/^\/+/, "")}`
        : "/workspace";

    const scratchRoot = mkdtempSync(join(tmpdir(), "rainbase-isolated-"));
    const scratchWorkspaceDir = join(scratchRoot, "workspace");
    const containerName = `rainbase-run-${randomUUID().slice(0, 12)}`;
    const imageDigest = this.InspectImageDigest(request.imageRef);
    const startedAt = performance.now();

    try {
      cpSync(resolvedSource, scratchWorkspaceDir, { recursive: true });
      const args = BuildHardenedContainerArgs({
        runtimeBin: this.runtimeBin,
        containerName,
        imageRef: request.imageRef,
        sourceSnapshotDir: resolvedSource,
        scratchWorkspaceDir,
        ...(request.readOnlyCacheDir !== undefined ? { readOnlyCacheDir: resolve(request.readOnlyCacheDir) } : {}),
        workingDir,
        cpuLimit,
        memoryMb,
        pidsLimit,
        allowNetwork,
        env: request.env ?? {},
        command: request.command,
      });

      const execution = await new Promise<{
        readonly stdout: string;
        readonly stderr: string;
        readonly exitCode: number;
        readonly timedOut: boolean;
        readonly processError: string | null;
      }>((resolveRun) => {
        execFile(
          this.runtimeBin,
          args,
          {
            encoding: "utf8",
            timeout: timeoutMs,
            maxBuffer: DEFAULT_MAX_OUTPUT_BYTES,
            killSignal: "SIGKILL",
          },
          (error, stdout, stderr) => {
            if (error === null) {
              resolveRun({ stdout, stderr, exitCode: 0, timedOut: false, processError: null });
              return;
            }
            const errWithMeta = error as NodeJS.ErrnoException & {
              readonly killed?: boolean;
              readonly signal?: string | null;
              readonly code?: number | string;
            };
            const processError = typeof errWithMeta.code === "string" ? errWithMeta.code : null;
            const timedOut = processError === null && (errWithMeta.killed === true || errWithMeta.signal === "SIGKILL");
            const exitCode = typeof errWithMeta.code === "number" ? errWithMeta.code : 1;
            resolveRun({ stdout, stderr, exitCode, timedOut, processError });
          },
        );
      });

      if (execution.processError !== null) {
        return Err(
          MakeError(
            execution.processError === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "resource_limit" : "recoverable_external",
            execution.processError === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "ISOLATED_OUTPUT_LIMIT" : "CONTAINER_RUNTIME_UNAVAILABLE",
            "Isolated command did not run to completion",
            { processError: execution.processError },
          ),
        );
      }
      const durationMs = Math.round(performance.now() - startedAt);
      return Ok({
        containerName,
        imageRef: request.imageRef,
        imageDigest,
        exitCode: execution.exitCode,
        timedOut: execution.timedOut,
        durationMs,
        stdout: execution.stdout,
        stderr: execution.stderr,
        stdoutDigest: SHA256Hex(execution.stdout),
        stderrDigest: SHA256Hex(execution.stderr),
        commandArgs: args,
      });
    } catch (error: unknown) {
      return Err(
        MakeError("recoverable_external", "ISOLATED_RUN_FAILED", "Isolated container execution failed", {
          reason: error instanceof Error ? error.message : "unknown",
        }),
      );
    } finally {
      this.ForceRemoveContainer(containerName);
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
}
