import { ComputeScopeDigest, Ok, type CanonicalValue, type Digest, type Result, type TaskId } from "../../state/index.ts";

export interface ToolApprovalScopeInput {
  readonly actionKind: string;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly taskId: TaskId;
  readonly args: CanonicalValue;
  readonly readPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly targetUrls: readonly string[];
}

export interface ToolApprovalScope {
  readonly actionKind: string;
  readonly scopeDigest: Digest;
  readonly targetRefs: readonly string[];
}

export function ComputeToolApprovalScope(input: ToolApprovalScopeInput): Result<ToolApprovalScope> {
  const digest = ComputeScopeDigest({
    actionKind: input.actionKind,
    args: input.args,
    readPaths: Sorted(input.readPaths),
    targetUrls: Sorted(input.targetUrls),
    taskId: input.taskId,
    tool: `${input.toolName}@${input.toolVersion}`,
    writePaths: Sorted(input.writePaths),
  });
  if (!digest.ok) {
    return digest;
  }
  return Ok({ actionKind: input.actionKind, scopeDigest: digest.value, targetRefs: [input.taskId] });
}

function Sorted(values: readonly string[]): readonly string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}
