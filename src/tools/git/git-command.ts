import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Err, MakeError, Ok, type Result } from "../../state/index.ts";

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const HARDENING_CONFIG: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "credential.helper=",
];

const LOCAL_ONLY_CONFIG: readonly string[] = ["-c", "protocol.allow=never"];

export interface GitCommandOptions {
  readonly input?: string | Uint8Array;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly allowNetwork?: boolean;
}

export const GIT_DIRECTORIES: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin"];
export const GIT_SEARCH_PATH = GIT_DIRECTORIES.join(":");
const EXECUTE_BITS = 0o111;

export function FindGitExecutable(directories: readonly string[] = GIT_DIRECTORIES): Result<string> {
  for (const directory of directories) {
    const candidate = join(directory, "git");
    if (!existsSync(candidate)) {
      continue;
    }
    const stat = statSync(candidate);
    if (stat.isFile() && (stat.mode & EXECUTE_BITS) !== 0) {
      return Ok(candidate);
    }
  }
  return Err(
    MakeError("invalid_input", "GIT_NOT_FOUND", "No git executable was found in the fixed system directories", {
      directories: [...directories],
    }),
  );
}

export function BuildGitEnvironment(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    PATH: GIT_SEARCH_PATH,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    ...extra,
  };
}

export function RunGitBytes(repoDir: string, args: readonly string[], options: GitCommandOptions = {}): Promise<Result<Buffer>> {
  const gitExecutable = FindGitExecutable();
  if (!gitExecutable.ok) {
    return Promise.resolve(gitExecutable);
  }
  const networkConfig = options.allowNetwork === true ? [] : LOCAL_ONLY_CONFIG;
  const fullArgs = [...HARDENING_CONFIG, ...networkConfig, "-C", repoDir, ...args];
  return new Promise((resolveRun) => {
    const child = execFile(
      gitExecutable.value,
      fullArgs,
      {
        encoding: "buffer",
        env: BuildGitEnvironment(options.env ?? {}),
        timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: options.maxOutputBytes ?? DEFAULT_GIT_MAX_OUTPUT_BYTES,
        killSignal: "SIGKILL",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveRun(Ok(stdout));
          return;
        }
        const meta = error as NodeJS.ErrnoException & { readonly killed?: boolean; readonly code?: number | string };
        const resourceLimited = meta.killed === true || meta.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolveRun(
          Err(
            MakeError(
              resourceLimited ? "resource_limit" : "persistence_failure",
              resourceLimited ? "GIT_COMMAND_LIMIT_EXCEEDED" : "GIT_COMMAND_FAILED",
              `git ${args[0] ?? ""} failed`,
              {
                exitCode: typeof meta.code === "number" ? meta.code : null,
                stderr: stderr.toString("utf8").slice(0, 2_000),
              },
            ),
          ),
        );
      },
    );
    child.stdin?.on("error", () => {
      child.kill("SIGKILL");
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

export async function RunGit(repoDir: string, args: readonly string[], options: GitCommandOptions = {}): Promise<Result<string>> {
  const result = await RunGitBytes(repoDir, args, options);
  if (!result.ok) {
    return result;
  }
  return Ok(result.value.toString("utf8"));
}
