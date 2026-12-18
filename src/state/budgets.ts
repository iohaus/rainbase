import { AssertSafeNonNegativeInteger, AssertSafePositiveInteger, CheckedAdd } from "./arithmetic.ts";
import { ParseRemediationEnvelope } from "./remediation-policy.ts";
import { Err, MakeError, Ok, type Result } from "./result.ts";
import type { BudgetUsage, RunPolicy, TaskBudget } from "./types.ts";

export function ValidatePolicy(policy: RunPolicy): Result<RunPolicy> {
  const checks = [
    AssertSafePositiveInteger(policy.missionDeadlineMs, "policy.missionDeadlineMs"),
    AssertSafePositiveInteger(policy.taskTimeoutMs, "policy.taskTimeoutMs"),
    AssertSafeNonNegativeInteger(policy.retryLimit, "policy.retryLimit"),
    AssertSafePositiveInteger(policy.workerLimit, "policy.workerLimit"),
    AssertSafeNonNegativeInteger(policy.tokenBudget, "policy.tokenBudget"),
    AssertSafePositiveInteger(policy.checkerCpuLimit, "policy.checkerCpuLimit"),
    AssertSafePositiveInteger(policy.checkerMemoryMb, "policy.checkerMemoryMb"),
    AssertSafePositiveInteger(policy.checkerTimeoutMs, "policy.checkerTimeoutMs"),
    AssertSafeNonNegativeInteger(policy.artifactLimit, "policy.artifactLimit"),
    AssertSafePositiveInteger(policy.maxArtifactBytes, "policy.maxArtifactBytes"),
    AssertSafeNonNegativeInteger(policy.delegationLimit, "policy.delegationLimit"),
    AssertSafePositiveInteger(policy.maxEvidenceGapSeconds, "policy.maxEvidenceGapSeconds"),
  ];
  for (const check of checks) {
    if (!check.ok) {
      return check;
    }
  }
  if (policy.remediation !== null) {
    const envelope = ParseRemediationEnvelope(policy.remediation);
    if (!envelope.ok) {
      return envelope;
    }
  }
  return Ok(policy);
}

export function CheckTaskBudgetWithinPolicy(
  budget: TaskBudget,
  policy: RunPolicy,
): Result<TaskBudget> {
  const checks = [
    AssertSafePositiveInteger(budget.maxDurationMs, "task.budget.maxDurationMs"),
    AssertSafeNonNegativeInteger(budget.maxTokens, "task.budget.maxTokens"),
    AssertSafeNonNegativeInteger(budget.maxRetries, "task.budget.maxRetries"),
    AssertSafeNonNegativeInteger(budget.maxArtifacts, "task.budget.maxArtifacts"),
    AssertSafeNonNegativeInteger(budget.maxDelegations, "task.budget.maxDelegations"),
  ];
  for (const check of checks) {
    if (!check.ok) {
      return check;
    }
  }
  if (budget.maxDurationMs > policy.taskTimeoutMs) {
    return Err(
      MakeError("resource_limit", "TASK_TIMEOUT_EXCEEDS_POLICY", "Task duration exceeds policy taskTimeoutMs", {
        maxDurationMs: budget.maxDurationMs,
        policyTaskTimeoutMs: policy.taskTimeoutMs,
      }),
    );
  }
  if (budget.maxRetries > policy.retryLimit) {
    return Err(
      MakeError("resource_limit", "TASK_RETRIES_EXCEED_POLICY", "Task retry budget exceeds policy retryLimit", {
        maxRetries: budget.maxRetries,
        policyRetryLimit: policy.retryLimit,
      }),
    );
  }
  if (budget.maxTokens > policy.tokenBudget) {
    return Err(
      MakeError("resource_limit", "TASK_TOKENS_EXCEED_POLICY", "Task token budget exceeds policy tokenBudget", {
        maxTokens: budget.maxTokens,
        policyTokenBudget: policy.tokenBudget,
      }),
    );
  }
  if (budget.maxArtifacts > policy.artifactLimit) {
    return Err(
      MakeError("resource_limit", "TASK_ARTIFACTS_EXCEED_POLICY", "Task artifact budget exceeds policy artifactLimit", {
        maxArtifacts: budget.maxArtifacts,
        policyArtifactLimit: policy.artifactLimit,
      }),
    );
  }
  if (budget.maxDelegations > policy.delegationLimit) {
    return Err(
      MakeError("resource_limit", "TASK_DELEGATIONS_EXCEED_POLICY", "Task delegation budget exceeds policy delegationLimit", {
        maxDelegations: budget.maxDelegations,
        policyDelegationLimit: policy.delegationLimit,
      }),
    );
  }
  return Ok(budget);
}

export function CheckRetryBudgetAvailable(
  existingAttemptCount: number,
  taskBudget: TaskBudget,
  policy: RunPolicy,
): Result<number> {
  const checkedCount = AssertSafeNonNegativeInteger(existingAttemptCount, "existingAttemptCount");
  if (!checkedCount.ok) {
    return checkedCount;
  }
  const effectiveRetryLimit = Math.min(taskBudget.maxRetries, policy.retryLimit);
  const maxAttempts = CheckedAdd(effectiveRetryLimit, 1, "maxAttempts");
  if (!maxAttempts.ok) {
    return maxAttempts;
  }
  if (existingAttemptCount >= maxAttempts.value) {
    return Err(
      MakeError("resource_limit", "RETRY_BUDGET_EXHAUSTED", "Task retry budget exhausted", {
        existingAttemptCount,
        maxAttempts: maxAttempts.value,
      }),
    );
  }
  return CheckedAdd(existingAttemptCount, 1, "nextAttemptNumber");
}

export function ConsumeBudget(
  usage: BudgetUsage,
  delta: Partial<BudgetUsage>,
  policy: RunPolicy,
): Result<BudgetUsage> {
  const nextTokens = CheckedAdd(usage.tokensUsed, delta.tokensUsed ?? 0, "tokensUsed");
  if (!nextTokens.ok) {
    return nextTokens;
  }
  if (nextTokens.value > policy.tokenBudget) {
    return Err(
      MakeError("resource_limit", "TOKEN_BUDGET_EXCEEDED", "Mission token budget exceeded", {
        nextTokens: nextTokens.value,
        tokenBudget: policy.tokenBudget,
      }),
    );
  }
  const nextArtifacts = CheckedAdd(usage.artifactsCreated, delta.artifactsCreated ?? 0, "artifactsCreated");
  if (!nextArtifacts.ok) {
    return nextArtifacts;
  }
  if (nextArtifacts.value > policy.artifactLimit) {
    return Err(
      MakeError("resource_limit", "ARTIFACT_BUDGET_EXCEEDED", "Mission artifact budget exceeded", {
        nextArtifacts: nextArtifacts.value,
        artifactLimit: policy.artifactLimit,
      }),
    );
  }
  const nextDelegations = CheckedAdd(
    usage.delegationsCreated,
    delta.delegationsCreated ?? 0,
    "delegationsCreated",
  );
  if (!nextDelegations.ok) {
    return nextDelegations;
  }
  if (nextDelegations.value > policy.delegationLimit) {
    return Err(
      MakeError("resource_limit", "DELEGATION_BUDGET_EXCEEDED", "Mission delegation budget exceeded", {
        nextDelegations: nextDelegations.value,
        delegationLimit: policy.delegationLimit,
      }),
    );
  }
  return Ok({
    tokensUsed: nextTokens.value,
    artifactsCreated: nextArtifacts.value,
    delegationsCreated: nextDelegations.value,
  });
}
