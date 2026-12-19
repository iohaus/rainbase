import { randomUUID } from "node:crypto";
import type { MissionCoordinator } from "../../coordinator/mission-coordinator.ts";
import {
  ActivePolicy,
  AsOperationId,
  Canonicalize,
  ComputeOperationKey,
  Err,
  HoldsActiveLease,
  MakeError,
  Ok,
  SHA256Hex,
  type Actor,
  type ApprovalId,
  type ApprovalScope,
  type AttemptId,
  type CanonicalValue,
  type Digest,
  type ExternalOperationRecord,
  type Mission,
  type MissionId,
  type OperationId,
  type RainbaseError,
  type Result,
  type RunPolicy,
  type TaskId,
} from "../../state/index.ts";
import { ComputeToolApprovalScope } from "./approval-scope.ts";
import { ValidatePathWithinScope, ValidateUrlWithinOrigins } from "./scope-checks.ts";

export type ToolCapability =
  | "read_repository"
  | "read_sonarqube"
  | "read_github"
  | "run_tests"
  | "run_checker"
  | "write_workspace"
  | "invoke_coding_worker"
  | "create_pull_request";

export interface TaskToolPolicy {
  readonly allowedCapabilities: readonly ToolCapability[];
  readonly allowedReadPaths: readonly string[];
  readonly allowedWritePaths: readonly string[];
  readonly allowedNetworkOrigins: readonly string[];
  readonly maxToolCalls: number;
  readonly workspaceRoot: string;
}

export interface ToolExecutionContext {
  readonly missionId: MissionId;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly operationId: OperationId;
  readonly idempotencyKey: string;
  readonly workspaceRoot: string;
  readonly resolvedPaths: readonly string[];
  readonly validatedUrls: readonly string[];
}

export type ToolHandlerOutcome<TOutput = unknown> =
  | { readonly status: "succeeded"; readonly output: TOutput; readonly receiptDigest?: Digest }
  | { readonly status: "failed"; readonly reason: string; readonly retrySafe: boolean }
  | { readonly status: "ambiguous"; readonly reason: string };

export interface ToolRegistration<TOutput = unknown> {
  readonly name: string;
  readonly version: string;
  readonly capability: ToolCapability;
  readonly externalSystem: string;
  readonly mutatesExternalState: boolean;
  readonly reappliesSafely?: boolean;
  readonly requiresApproval: boolean;
  readonly approvalActionKind?: string;
  readonly timeoutMs?: number;
  Authorize?(mission: Mission, args: CanonicalValue, actor: Actor): Result<void>;
  Reconcile?(args: CanonicalValue, operation: ExternalOperationRecord): Promise<ReconcileOutcome>;
  Execute(args: CanonicalValue, context: ToolExecutionContext): Promise<ToolHandlerOutcome<TOutput>>;
}

export type ReconcileOutcome =
  | { readonly status: "reconciled"; readonly receiptDigest: Digest; readonly note: string }
  | { readonly status: "failed"; readonly note: string }
  | { readonly status: "unknown"; readonly note: string };

export interface OperationReconciliation {
  readonly operationId: OperationId;
  readonly toolKind: string;
  readonly previousStatus: string;
  readonly outcome: "reconciled" | "failed" | "unknown";
  readonly note: string;
}

export interface ToolInvocationRequest {
  readonly missionId: MissionId;
  readonly taskId: TaskId;
  readonly attemptId: AttemptId;
  readonly actor: Actor;
  readonly toolName: string;
  readonly args: CanonicalValue;
  readonly readPaths?: readonly string[];
  readonly writePaths?: readonly string[];
  readonly targetUrls?: readonly string[];
  readonly approvalId?: ApprovalId | null;
}

export type ToolScopeRequest = Pick<ToolInvocationRequest, "missionId" | "taskId" | "toolName" | "args" | "readPaths" | "writePaths" | "targetUrls">;

interface ResolvedTargets {
  readonly readPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly targetUrls: readonly string[];
}

export interface ToolInvocationResult<TOutput = unknown> {
  readonly operationId: OperationId;
  readonly operationKey: Digest;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly receiptDigest: Digest;
  readonly output: TOutput;
}

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

export class ToolGateway {
  private readonly coordinator: MissionCoordinator;
  private readonly tools = new Map<string, ToolRegistration>();
  private readonly taskPolicies = new Map<string, TaskToolPolicy>();

  constructor(coordinator: MissionCoordinator) {
    this.coordinator = coordinator;
  }

  RegisterTool<TOutput>(tool: ToolRegistration<TOutput>): Result<void> {
    if (this.tools.has(tool.name)) {
      return Err(MakeError("invalid_input", "DUPLICATE_TOOL_NAME", `Tool ${tool.name} is already registered`));
    }
    this.tools.set(tool.name, tool);
    return Ok(undefined);
  }

  SetTaskPolicy(missionId: MissionId, taskId: TaskId, policy: TaskToolPolicy): void {
    this.taskPolicies.set(`${missionId}:${taskId}`, policy);
  }

  private AuditDenial(
    request: ToolInvocationRequest,
    error: RainbaseError,
  ): Result<never> {
    this.coordinator.RecordAuditEvent(
      request.missionId,
      request.actor,
      "tool_call_denied",
      request.taskId,
      request.attemptId,
      {
        toolName: request.toolName,
        errorCategory: error.category,
        errorCode: error.code,
        message: error.message,
      },
    );
    return Err(error);
  }

  async Invoke<TOutput = unknown>(
    request: ToolInvocationRequest,
  ): Promise<Result<ToolInvocationResult<TOutput>>> {
    const tool = this.tools.get(request.toolName);
    if (tool === undefined) {
      return this.AuditDenial(
        request,
        MakeError("authorization_violation", "UNKNOWN_TOOL", `Tool ${request.toolName} is not registered`),
      );
    }

    const loaded = this.coordinator.InspectMission(request.missionId);
    if (!loaded.ok) {
      return loaded;
    }
    const mission = loaded.value;
    const runPolicy = ActivePolicy(mission);
    if (runPolicy === undefined) {
      return this.AuditDenial(
        request,
        MakeError("invariant_violation", "MISSING_POLICY", "Mission policy is missing"),
      );
    }
    if (mission.status !== "running" || !mission.session.active) {
      return this.AuditDenial(
        request,
        MakeError("domain_outcome", "MISSION_NOT_RUNNING", `Tool calls require running mission, got ${mission.status}`),
      );
    }

    const task = mission.tasks[request.taskId];
    const attempt = mission.attempts[request.attemptId];
    if (task === undefined || attempt?.taskId !== request.taskId) {
      return this.AuditDenial(
        request,
        MakeError("authorization_violation", "UNKNOWN_ATTEMPT", "Attempt does not exist for task"),
      );
    }
    if (attempt.status !== "running" || !HoldsActiveLease(mission, request.taskId, attempt)) {
      return this.AuditDenial(
        request,
        MakeError("authorization_violation", "STALE_OR_INACTIVE_LEASE", "Attempt does not hold an active lease"),
      );
    }

    const taskPolicyKey = `${request.missionId}:${request.taskId}`;
    const taskPolicy = this.taskPolicies.get(taskPolicyKey);
    if (taskPolicy === undefined) {
      return this.AuditDenial(
        request,
        MakeError("authorization_violation", "NO_TASK_TOOL_POLICY", `No tool policy granted for task ${request.taskId}`),
      );
    }
    if (!taskPolicy.allowedCapabilities.includes(tool.capability)) {
      return this.AuditDenial(
        request,
        MakeError(
          "authorization_violation",
          "CAPABILITY_DENIED",
          `Task ${request.taskId} is not permitted capability ${tool.capability}`,
          { capability: tool.capability, toolName: tool.name },
        ),
      );
    }

    const priorCalls = Object.values(mission.externalOperations).filter((operation) => operation.taskId === request.taskId).length;
    if (priorCalls >= taskPolicy.maxToolCalls) {
      return this.AuditDenial(
        request,
        MakeError("resource_limit", "TOOL_CALL_BUDGET_EXCEEDED", `Task ${request.taskId} exceeded maxToolCalls`, {
          maxToolCalls: taskPolicy.maxToolCalls,
        }),
      );
    }

    const targets = ResolveTargets(request, taskPolicy, runPolicy);
    if (!targets.ok) {
      return this.AuditDenial(request, targets.error);
    }

    let approval: { readonly approvalId: ApprovalId; readonly scope: ApprovalScope } | undefined;
    if (tool.requiresApproval) {
      if (request.approvalId === undefined || request.approvalId === null) {
        return this.AuditDenial(
          request,
          MakeError("authorization_violation", "APPROVAL_REQUIRED", `Tool ${tool.name} requires an explicit approval`),
        );
      }
      const scope = ScopeOf(tool, request, targets.value);
      if (!scope.ok) {
        return this.AuditDenial(request, scope.error);
      }
      approval = { approvalId: request.approvalId, scope: scope.value };
    }

    if (tool.Authorize !== undefined) {
      const authorized = tool.Authorize(mission, request.args, request.actor);
      if (!authorized.ok) {
        return this.AuditDenial(request, authorized.error);
      }
    }

    const canonicalArgs = Canonicalize(request.args);
    if (!canonicalArgs.ok) {
      return this.AuditDenial(request, canonicalArgs.error);
    }
    const requestDigest = SHA256Hex(canonicalArgs.value);
    const opKeyResult = ComputeOperationKey({
      missionId: request.missionId,
      taskId: request.taskId,
      taskKey: task.taskKey,
      operationKind: `${tool.name}@${tool.version}`,
      canonicalRequest: request.args,
    });
    if (!opKeyResult.ok) {
      return this.AuditDenial(request, opKeyResult.error);
    }
    const operationKey = opKeyResult.value;
    const operationId = AsOperationId(`op-${randomUUID()}`);

    const begun = this.coordinator.BeginExternalOperation(
      request.missionId,
      {
        operationId,
        operationKey,
        taskId: request.taskId,
        attemptId: request.attemptId,
        kind: `${tool.name}@${tool.version}`,
        externalSystem: tool.externalSystem,
        requestDigest,
        idempotencyKey: operationKey,
        appliesOnce: tool.mutatesExternalState && tool.reappliesSafely !== true,
        requestArgs: request.args,
        ...(approval === undefined
          ? {}
          : {
              approval: {
                approvalId: approval.approvalId,
                actionKind: approval.scope.actionKind,
                scopeDigest: approval.scope.scopeDigest,
                targetRefs: approval.scope.targetRefs,
              },
            }),
      },
      request.actor,
    );
    if (!begun.ok) {
      return this.AuditDenial(request, begun.error);
    }

    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const context: ToolExecutionContext = {
      missionId: request.missionId,
      taskId: request.taskId,
      attemptId: request.attemptId,
      operationId,
      idempotencyKey: operationKey,
      workspaceRoot: taskPolicy.workspaceRoot,
      resolvedPaths: [...targets.value.readPaths, ...targets.value.writePaths],
      validatedUrls: targets.value.targetUrls,
    };

    let outcome: ToolHandlerOutcome;
    try {
      outcome = await ExecuteWithTimeout(tool.Execute(request.args, context), timeoutMs);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : "Tool execution failed ambiguously";
      this.coordinator.SettleExternalOperation(
        request.missionId,
        operationId,
        "unknown",
        reason,
        null,
        request.actor,
      );
      return Err(
        MakeError("unknown_external", "TOOL_OUTCOME_UNKNOWN", `Tool ${tool.name} terminated with unknown outcome: ${reason}`, {
          operationId,
          operationKey,
        }),
      );
    }

    if (outcome.status === "ambiguous") {
      this.coordinator.SettleExternalOperation(
        request.missionId,
        operationId,
        "unknown",
        outcome.reason,
        null,
        request.actor,
      );
      return Err(
        MakeError("unknown_external", "TOOL_OUTCOME_UNKNOWN", outcome.reason, {
          operationId,
          operationKey,
        }),
      );
    }

    if (outcome.status === "failed") {
      const targetOutcome = outcome.retrySafe || !tool.mutatesExternalState ? "failed" : "unknown";
      this.coordinator.SettleExternalOperation(
        request.missionId,
        operationId,
        targetOutcome,
        outcome.reason,
        null,
        request.actor,
      );
      return Err(
        MakeError(
          targetOutcome === "unknown" ? "unknown_external" : "recoverable_external",
          targetOutcome === "unknown" ? "TOOL_OUTCOME_UNKNOWN" : "TOOL_EXECUTION_FAILED",
          outcome.reason,
          { operationId, operationKey },
        ),
      );
    }

    const receiptDigest = outcome.receiptDigest ?? SHA256Hex(JSON.stringify(outcome.output ?? null));
    const completed = this.coordinator.RecordExternalReceipt(
      request.missionId,
      operationId,
      receiptDigest,
      request.actor,
    );
    if (!completed.ok) {
      return completed;
    }
    const settled = this.coordinator.SettleExternalOperation(
      request.missionId,
      operationId,
      "reconciled",
      "Tool execution completed with verified receipt",
      receiptDigest,
      request.actor,
    );
    if (!settled.ok) {
      return settled;
    }

    return Ok({
      operationId,
      operationKey,
      toolName: tool.name,
      toolVersion: tool.version,
      receiptDigest,
      output: outcome.output as TOutput,
    });
  }

  ApprovalScopeFor(request: ToolScopeRequest): Result<ApprovalScope> {
    const tool = this.tools.get(request.toolName);
    if (tool === undefined) {
      return Err(MakeError("authorization_violation", "UNKNOWN_TOOL", `Tool ${request.toolName} is not registered`));
    }
    const taskPolicy = this.taskPolicies.get(`${request.missionId}:${request.taskId}`);
    if (taskPolicy === undefined) {
      return Err(MakeError("authorization_violation", "NO_TASK_TOOL_POLICY", `No tool policy granted for task ${request.taskId}`));
    }
    const loaded = this.coordinator.InspectMission(request.missionId);
    if (!loaded.ok) {
      return loaded;
    }
    const runPolicy = ActivePolicy(loaded.value);
    if (runPolicy === undefined) {
      return Err(MakeError("invariant_violation", "MISSING_POLICY", "Mission policy is missing"));
    }
    const targets = ResolveTargets(request, taskPolicy, runPolicy);
    if (!targets.ok) {
      return targets;
    }
    return ScopeOf(tool, request, targets.value);
  }

  async ReconcileOperations(missionId: MissionId, actor: Actor): Promise<Result<readonly OperationReconciliation[]>> {
    const loaded = this.coordinator.InspectMission(missionId);
    if (!loaded.ok) {
      return loaded;
    }
    const toolsByKind = new Map<string, ToolRegistration>();
    for (const tool of this.tools.values()) {
      toolsByKind.set(`${tool.name}@${tool.version}`, tool);
    }
    const pending = Object.values(loaded.value.externalOperations)
      .filter((operation) => operation.status === "requested" || operation.status === "unknown")
      .sort((left, right) => left.operationId.localeCompare(right.operationId));
    const results: OperationReconciliation[] = [];
    for (const operation of pending) {
      const tool = toolsByKind.get(operation.kind);
      let outcome: ReconcileOutcome;
      if (tool?.Reconcile === undefined) {
        outcome = { status: "unknown", note: `No reconciliation is available for ${operation.kind}` };
      } else if (operation.requestArgs === null) {
        outcome = { status: "unknown", note: "The operation's request arguments were not recorded" };
      } else {
        try {
          outcome = await ExecuteWithTimeout(tool.Reconcile(operation.requestArgs, operation), tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
        } catch (error: unknown) {
          outcome = { status: "unknown", note: `Reconciliation did not complete: ${error instanceof Error ? error.message : "unknown"}` };
        }
      }
      if (outcome.status !== "unknown" || operation.status === "requested") {
        const settled = this.coordinator.SettleExternalOperation(
          missionId,
          operation.operationId,
          outcome.status,
          outcome.note,
          outcome.status === "reconciled" ? outcome.receiptDigest : null,
          actor,
        );
        if (!settled.ok) {
          return settled;
        }
      }
      results.push({
        operationId: operation.operationId,
        toolKind: operation.kind,
        previousStatus: operation.status,
        outcome: outcome.status,
        note: outcome.note,
      });
    }
    return Ok(results);
  }
}

function ResolveTargets(request: ToolScopeRequest, taskPolicy: TaskToolPolicy, runPolicy: RunPolicy): Result<ResolvedTargets> {
  const readPaths: string[] = [];
  for (const readPath of request.readPaths ?? []) {
    const checked = ValidatePathWithinScope(taskPolicy.workspaceRoot, readPath, taskPolicy.allowedReadPaths);
    if (!checked.ok) {
      return checked;
    }
    readPaths.push(checked.value);
  }
  const writePaths: string[] = [];
  for (const writePath of request.writePaths ?? []) {
    const taskChecked = ValidatePathWithinScope(taskPolicy.workspaceRoot, writePath, taskPolicy.allowedWritePaths);
    if (!taskChecked.ok) {
      return taskChecked;
    }
    const missionChecked = ValidatePathWithinScope(taskPolicy.workspaceRoot, writePath, runPolicy.writeScope);
    if (!missionChecked.ok) {
      return missionChecked;
    }
    writePaths.push(taskChecked.value);
  }
  const targetUrls: string[] = [];
  for (const rawUrl of request.targetUrls ?? []) {
    const checked = ValidateUrlWithinOrigins(rawUrl, taskPolicy.allowedNetworkOrigins, runPolicy.networkScope);
    if (!checked.ok) {
      return checked;
    }
    targetUrls.push(checked.value);
  }
  return Ok({ readPaths, writePaths, targetUrls });
}

function ScopeOf(tool: ToolRegistration, request: ToolScopeRequest, targets: ResolvedTargets): Result<ApprovalScope> {
  return ComputeToolApprovalScope({
    actionKind: tool.approvalActionKind ?? tool.name,
    toolName: tool.name,
    toolVersion: tool.version,
    taskId: request.taskId,
    args: request.args,
    ...targets,
  });
}

async function ExecuteWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Tool timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
