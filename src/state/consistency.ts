import { CheckApprovalDocument } from "./approval-ops.ts";
import { EvaluateReviewEligibility } from "./change-ops.ts";
import {
  ActivePolicy,
  ActiveRevision,
  AreRequiredPropertiesResolved,
  AreRequiredTasksFinished,
  ContainsDependencyCycle,
  HasDurableTaskResult,
  HasInFlightAttempts,
  RequiredPropertyIds,
  RequiredTaskIds,
} from "./queries.ts";
import type { Mission } from "./types.ts";

export interface ConsistencyViolation {
  readonly rule: string;
  readonly message: string;
}

export function ValidateMissionConsistency(mission: Mission): readonly ConsistencyViolation[] {
  const violations: ConsistencyViolation[] = [];

  if (ActiveRevision(mission) === undefined) {
    violations.push({ rule: "missing_active_revision", message: "currentRevisionId does not resolve" });
  }
  if (ActivePolicy(mission) === undefined) {
    violations.push({ rule: "missing_active_policy", message: "active mission policy does not resolve" });
  }

  if (ContainsDependencyCycle(mission.tasks)) {
    violations.push({ rule: "dependency_cycle", message: "task dependency graph contains a cycle" });
  }

  for (const task of Object.values(mission.tasks)) {
    if (
      (task.status === "ready" ||
        task.status === "running" ||
        task.status === "retryable" ||
        task.status === "committed") &&
      !task.dependencies.every((depId) => mission.tasks[depId]?.status === "committed")
    ) {
      violations.push({
        rule: "dependency_not_committed",
        message: `task ${task.taskId} is ${task.status} before dependencies committed`,
      });
    }
    if (task.status === "committed") {
      if (!HasDurableTaskResult(mission, task.taskId)) {
        violations.push({
          rule: "committed_task_missing_durable_artifact",
          message: `committed task ${task.taskId} lacks a durable result artifact`,
        });
      }
      const committedAttempts = Object.values(mission.attempts).filter(
        (attempt) => attempt.taskId === task.taskId && attempt.status === "committed",
      );
      if (committedAttempts.length !== 1) {
        violations.push({
          rule: "duplicate_committed_attempt",
          message: `committed task ${task.taskId} must have exactly one committed attempt`,
        });
      }
    }
    if (task.activeLease !== null) {
      if (task.activeLease.fence > task.fenceCounter) {
        violations.push({
          rule: "lease_fence_exceeds_counter",
          message: `lease fence on ${task.taskId} exceeds task fence counter`,
        });
      }
      const matchingAttempt = Object.values(mission.attempts).find(
        (attempt) =>
          attempt.taskId === task.taskId &&
          attempt.workerId === task.activeLease?.workerId &&
          attempt.fence === task.activeLease.fence &&
          (attempt.status === "running" || attempt.status === "output_verified"),
      );
      if (matchingAttempt === undefined) {
        violations.push({
          rule: "orphan_lease",
          message: `active lease on ${task.taskId} has no matching in-flight attempt`,
        });
      }
    }
  }

  for (let i = 0; i < mission.events.length; i += 1) {
    const evt = mission.events[i];
    if (evt !== undefined && evt.sequence !== i + 1) {
      violations.push({
        rule: "event_sequence_gap",
        message: `event sequence ${String(evt.sequence)} breaks strict monotonicity`,
      });
    }
  }

  for (const verification of Object.values(mission.verifications)) {
    if (
      verification.status === "pass" &&
      (!verification.completedCleanly || !verification.outputValid || !verification.inputsMatched)
    ) {
      violations.push({
        rule: "unsupported_verification_pass",
        message: `verification ${verification.verificationId} recorded pass without complete valid inputs`,
      });
    }
    if (mission.artifacts[verification.rawOutputArtifactId]?.status !== "durable") {
      violations.push({
        rule: "verification_artifact_not_durable",
        message: `verification ${verification.verificationId} references a non-durable output artifact`,
      });
    }
  }

  const requests = Object.values(mission.approvalRequests).sort((left, right) => left.requestId.localeCompare(right.requestId));
  for (const request of requests) {
    if (!CheckApprovalDocument(request.scopeDocument, request.scopeDigest).ok) {
      violations.push({
        rule: "approval_document_mismatch",
        message: `approval request ${request.requestId} has a scope document that does not match its digest or limits`,
      });
    }
  }

  const unsettledKeys = new Set<string>();
  const operations = Object.values(mission.externalOperations).sort((left, right) => left.operationId.localeCompare(right.operationId));
  for (const operation of operations) {
    if (operation.status !== "requested" && operation.status !== "unknown") {
      continue;
    }
    if (unsettledKeys.has(operation.operationKey)) {
      violations.push({
        rule: "duplicate_unsettled_operation_key",
        message: `operation ${operation.operationId} duplicates another unsettled operation with the same key`,
      });
    }
    unsettledKeys.add(operation.operationKey);
  }

  if (mission.status === "completed") {
    const reportDurable =
      mission.finalReportArtifactId !== null &&
      mission.artifacts[mission.finalReportArtifactId]?.status === "durable";
    if (
      !AreRequiredTasksFinished(mission) ||
      !AreRequiredPropertiesResolved(mission) ||
      HasInFlightAttempts(mission) ||
      !reportDurable
    ) {
      violations.push({
        rule: "incomplete_mission_finalized",
        message: "completed mission does not satisfy completion requirements",
      });
    }
  }

  for (const change of Object.values(mission.changes)) {
    if (change.status === "review_ready" && !EvaluateReviewEligibility(mission, change).ok) {
      violations.push({
        rule: "change_review_gates_unmet",
        message: `change ${change.changeId} marked review_ready without passing all checks`,
      });
    }
  }

  if (!mission.session.active && mission.session.continuousActiveMs !== 0) {
    violations.push({
      rule: "inactive_session_nonzero_uptime",
      message: "continuousActiveMs must be zero when session is inactive",
    });
  }

  for (const reqTaskId of RequiredTaskIds(mission)) {
    if (mission.tasks[reqTaskId] === undefined) {
      violations.push({ rule: "undefined_required_task", message: `required task ${reqTaskId} is undefined` });
    }
  }
  for (const reqPropId of RequiredPropertyIds(mission)) {
    if (mission.properties[reqPropId] === undefined) {
      violations.push({
        rule: "undefined_required_property",
        message: `required property ${reqPropId} is undefined`,
      });
    }
  }

  for (const attempt of Object.values(mission.attempts)) {
    if (mission.tasks[attempt.taskId]?.createdInRevision !== attempt.createdInRevision) {
      violations.push({
        rule: "attempt_revision_mismatch",
        message: `attempt ${attempt.attemptId} revision does not match task`,
      });
    }
  }

  for (const artifact of Object.values(mission.artifacts)) {
    if (
      artifact.producerAttemptId !== null &&
      mission.attempts[artifact.producerAttemptId]?.createdInRevision !== artifact.createdInRevision
    ) {
      violations.push({
        rule: "artifact_revision_mismatch",
        message: `artifact ${artifact.artifactId} revision does not match producer attempt`,
      });
    }
  }

  return violations;
}
