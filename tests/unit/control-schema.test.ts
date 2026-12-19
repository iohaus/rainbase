import { describe, expect, it } from "vitest";
import { ControlRequestSchema } from "../../src/host/control-schema.ts";
import { HostMissionInput } from "../support/host-fixtures.ts";

function Issues(body: unknown): readonly string[] {
  const parsed = ControlRequestSchema.safeParse(body);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
}

describe("Control request validation", () => {
  it("accepts a complete mission definition and reproduces it exactly", () => {
    const definition = HostMissionInput("m-valid", [{ id: "t1", kind: "analysis" }]);
    const parsed = ControlRequestSchema.safeParse({ action: "mission.create", payload: definition });
    expect(parsed.success && parsed.data).toEqual({ action: "mission.create", payload: definition });
  });

  it("refuses unknown actions, missing or extra fields, wrong types and identifiers outside the id pattern", () => {
    expect(Issues({ action: "mission.delete", payload: { missionId: "m-1" } })).toEqual(["action"]);
    expect(Issues({ action: "mission.pause", payload: { missionId: "m-1" } })).toEqual(["payload.reason"]);
    expect(Issues({ action: "mission.start", payload: { missionId: "m-1", force: true } })).toEqual(["payload"]);
    expect(Issues({ action: "mission.start", payload: { missionId: "../etc/passwd" } })).toEqual(["payload.missionId"]);
    expect(Issues({ action: "mission.start", payload: { missionId: 42 } })).toEqual(["payload.missionId"]);
    expect(Issues({ action: "approval.decide", payload: { missionId: "m-1", approvalId: "a", requestId: "r", decision: "maybe", expiresAtUtc: null } })).toEqual([
      "payload.decision",
    ]);
    expect(Issues({ action: "events.list", payload: { missionId: "m-1", limit: 1_000_000 } })).toEqual(["payload.limit"]);
    expect(Issues(null).length).toBeGreaterThan(0);
  });

  it("does not let a client inject imported artifacts, flags or invalid policies into a mission definition", () => {
    const definition = HostMissionInput("m-bad", [{ id: "t1", kind: "analysis" }]);
    expect(Issues({ action: "mission.create", payload: { ...definition, importedArtifacts: [], needsHumanDecision: true } })).toEqual(["payload"]);
    expect(Issues({ action: "mission.create", payload: { ...definition, policy: { ...definition.policy, workerLimit: 0 } } })).toEqual(["payload.policy.workerLimit"]);
    expect(Issues({ action: "mission.create", payload: { ...definition, policy: { ...definition.policy, remediation: { anything: "goes" } } } })).toEqual([
      "payload.policy.remediation",
    ]);
    const badTask = { ...definition.initialTasks[0], taskKey: "not-a-digest" };
    expect(Issues({ action: "mission.create", payload: { ...definition, initialTasks: [badTask] } })).toEqual(["payload.initialTasks.0.taskKey"]);
  });
});
