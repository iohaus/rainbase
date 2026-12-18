import type { ChangeCheckKind, ChangeRecord, CheckOutcome } from "../state/index.ts";
import type { SonarQubeClient } from "../tools/sonarqube/index.ts";
import { ValidateCandidateCommit, type ScannerExecutor, type SleepFn } from "../tools/sonarqube/index.ts";
import type { IsolatedCommandRunner } from "../tools/verification/index.ts";

export interface CandidateCheckContext {
  readonly change: ChangeRecord;
  readonly candidateCommit: string;
  readonly worktreeDir: string;
  readonly pullRequestNumber: number | null;
}

export interface CandidateCheckReport {
  readonly outcome: CheckOutcome;
  readonly summary: string;
  readonly evidence: Uint8Array;
}

export interface CandidateCheck {
  readonly kind: ChangeCheckKind;
  readonly needsPullRequest: boolean;
  Run(context: CandidateCheckContext): Promise<CandidateCheckReport>;
}

const RUNTIME_FAILURE_EXIT_CODES: ReadonlySet<number> = new Set([125, 126, 127]);

function Evidence(payload: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(payload), "utf8");
}

export interface IsolatedTestCheckConfig {
  readonly imageRef: string;
  readonly command: readonly string[];
  readonly readOnlyCacheDir?: string;
  readonly cpuLimit: number;
  readonly memoryMb: number;
  readonly pidsLimit: number;
  readonly timeoutMs: number;
}

export class IsolatedTestCheck implements CandidateCheck {
  readonly kind = "build_and_tests" as const;
  readonly needsPullRequest = false;
  private readonly runner: IsolatedCommandRunner;
  private readonly config: IsolatedTestCheckConfig;

  constructor(runner: IsolatedCommandRunner, config: IsolatedTestCheckConfig) {
    this.runner = runner;
    this.config = config;
  }

  async Run(context: CandidateCheckContext): Promise<CandidateCheckReport> {
    const run = await this.runner.Run({
      imageRef: this.config.imageRef,
      sourceSnapshotDir: context.worktreeDir,
      command: this.config.command,
      ...(this.config.readOnlyCacheDir !== undefined ? { readOnlyCacheDir: this.config.readOnlyCacheDir } : {}),
      cpuLimit: this.config.cpuLimit,
      memoryMb: this.config.memoryMb,
      pidsLimit: this.config.pidsLimit,
      timeoutMs: this.config.timeoutMs,
    });
    if (!run.ok) {
      return {
        outcome: "unknown",
        summary: `Isolated test run could not complete: ${run.error.message}`,
        evidence: Evidence({ candidateCommit: context.candidateCommit, error: run.error }),
      };
    }
    const result = run.value;
    const runtimeFailure = RUNTIME_FAILURE_EXIT_CODES.has(result.exitCode);
    const outcome: CheckOutcome = result.timedOut || runtimeFailure ? "unknown" : result.exitCode === 0 ? "pass" : "fail";
    return {
      outcome,
      summary: result.timedOut
        ? `Tests timed out after ${String(result.durationMs)} ms`
        : runtimeFailure
          ? `The container runtime could not run the tests (exit ${String(result.exitCode)})`
          : `Tests exited with ${String(result.exitCode)} in ${String(result.durationMs)} ms`,
      evidence: Evidence({
        candidateCommit: context.candidateCommit,
        imageRef: result.imageRef,
        imageDigest: result.imageDigest,
        command: this.config.command,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
      }),
    };
  }
}

export interface SonarQubeGateCheckConfig {
  readonly client: SonarQubeClient;
  readonly projectKey: string;
  readonly runScanner: ScannerExecutor;
  readonly needsPullRequest: boolean;
  readonly maxPolls?: number;
  readonly pollIntervalMs?: number;
  readonly sleepFn?: SleepFn;
}

export class SonarQubeGateCheck implements CandidateCheck {
  readonly kind = "sonarqube_quality_gate" as const;
  readonly needsPullRequest: boolean;
  private readonly config: SonarQubeGateCheckConfig;

  constructor(config: SonarQubeGateCheckConfig) {
    this.config = config;
    this.needsPullRequest = config.needsPullRequest;
  }

  async Run(context: CandidateCheckContext): Promise<CandidateCheckReport> {
    if (this.needsPullRequest && context.pullRequestNumber === null) {
      return {
        outcome: "unknown",
        summary: "SonarQube analysis needs a draft validation pull request and none is available",
        evidence: Evidence({ candidateCommit: context.candidateCommit, reason: "missing_pull_request" }),
      };
    }
    const validated = await ValidateCandidateCommit({
      client: this.config.client,
      projectKey: this.config.projectKey,
      candidateSha: context.candidateCommit,
      worktreeDir: context.worktreeDir,
      runScanner: this.config.runScanner,
      ...(context.pullRequestNumber !== null ? { pullRequestKey: String(context.pullRequestNumber) } : {}),
      ...(this.config.maxPolls !== undefined ? { maxPolls: this.config.maxPolls } : {}),
      ...(this.config.pollIntervalMs !== undefined ? { pollIntervalMs: this.config.pollIntervalMs } : {}),
      ...(this.config.sleepFn !== undefined ? { sleepFn: this.config.sleepFn } : {}),
    });
    if (!validated.ok) {
      return {
        outcome: "unknown",
        summary: `SonarQube validation could not complete: ${validated.error.message}`,
        evidence: Evidence({ candidateCommit: context.candidateCommit, error: validated.error }),
      };
    }
    const result = validated.value;
    return {
      outcome: result.outcome,
      summary: result.reason,
      evidence: Evidence(result),
    };
  }
}
