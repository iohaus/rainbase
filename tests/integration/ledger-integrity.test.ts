import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MissionLedger } from "../../src/persistence/ledger/mission-ledger.ts";
import {
  AsApprovalRequestId,
  AsMissionId,
  BuildMissionEvent,
  Canonicalize,
  InitializeMission,
  OpenApprovalRequest,
  SHA256Hex,
  type CanonicalValue,
  type Mission,
} from "../../src/state/index.ts";
import { Apply, At, COORDINATOR, HUMAN, Launched, RunTask } from "../support/pure-mission.ts";
import { RECOVERY_MISSION_ID, RecoveryMissionInput, T1 } from "../support/recovery-fixtures.ts";
import { ScopeOf, type TestScope } from "../support/test-scope.ts";

function OpenLedger(scope: TestScope, dir: string): MissionLedger {
  const opened = MissionLedger.Open(join(dir, "rainbase.sqlite"));
  if (!opened.ok) throw new Error(opened.error.message);
  return scope.Keep(opened.value);
}

function Persist(ledger: MissionLedger, mission: Mission): void {
  const event = mission.events.at(-1);
  if (event === undefined) throw new Error("mission has no events");
  const committed = ledger.CommitChange(mission, event);
  if (!committed.ok) throw new Error(committed.error.message);
}

function Seeded(scope: TestScope): { readonly dir: string; readonly ledger: MissionLedger; readonly mission: Mission } {
  const dir = scope.DataDir("rainbase-ledger-integrity-");
  const ledger = OpenLedger(scope, dir);
  const created = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
  Persist(ledger, created);
  const mission = RunTask(Launched(), T1, 10);
  let current = created;
  for (const event of mission.events.slice(1)) {
    current = { ...mission, events: mission.events.slice(0, event.sequence) };
    const committed = ledger.CommitChange(current, event);
    if (!committed.ok) throw new Error(committed.error.message);
  }
  return { dir, ledger, mission: current };
}

describe.concurrent("Ledger integrity", () => {
  it("refuses to commit an inconsistent mission and leaves the stored state untouched", (context) => {
    const scope = ScopeOf(context);
    const { ledger, mission } = Seeded(scope);
    const corrupted: Mission = { ...mission, status: "completed" };
    const event = BuildMissionEvent(corrupted, COORDINATOR, At(100), { kind: "mission_completed" });
    if (!event.ok) throw new Error(event.error.message);
    const result = ledger.CommitChange({ ...corrupted, events: [...corrupted.events, event.value] }, event.value);
    expect(!result.ok && result.error.code).toBe("CONSISTENCY_VIOLATION_BEFORE_COMMIT");
    const reloaded = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(reloaded.ok && reloaded.value.status).toBe("running");
    expect(reloaded.ok && reloaded.value.events.length).toBe(mission.events.length);
  });

  it("rejects a write from a stale copy of the mission whose next event number is already taken", (context) => {
    const scope = ScopeOf(context);
    const { ledger, mission } = Seeded(scope);
    const stale: Mission = { ...mission, events: mission.events.slice(0, -1) };
    const event = BuildMissionEvent(stale, COORDINATOR, At(100), { kind: "audit_note" });
    if (!event.ok) throw new Error(event.error.message);
    expect(event.value.sequence).toBe(mission.events.length);
    const result = ledger.CommitChange({ ...stale, status: "paused", events: [...stale.events, event.value] }, event.value);
    expect(!result.ok && result.error.code).toBe("LEDGER_COMMIT_FAILED");
    const reloaded = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(reloaded.ok && reloaded.value.status).toBe("running");
    expect(reloaded.ok && reloaded.value.events.map((stored) => stored.kind)).toEqual(mission.events.map((stored) => stored.kind));
  });

  it("refuses to load a stored mission whose records were altered into an inconsistent or unreadable state", (context) => {
    const scope = ScopeOf(context);
    const { dir, ledger } = Seeded(scope);
    const db = new DatabaseSync(join(dir, "rainbase.sqlite"));
    const row = db.prepare("SELECT payload_json FROM tasks WHERE mission_id = ? AND task_id = ?").get(RECOVERY_MISSION_ID, T1) as { payload_json: string };
    const task = JSON.parse(row.payload_json) as Record<string, unknown>;
    db.prepare("UPDATE tasks SET payload_json = ? WHERE mission_id = ? AND task_id = ?").run(JSON.stringify({ ...task, committedArtifactId: "x-ghost" }), RECOVERY_MISSION_ID, T1);
    const inconsistent = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(!inconsistent.ok && inconsistent.error.code).toBe("PERSISTED_CONSISTENCY_VIOLATION");

    db.prepare("UPDATE tasks SET payload_json = ? WHERE mission_id = ? AND task_id = ?").run("{not json", RECOVERY_MISSION_ID, T1);
    const unreadable = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(!unreadable.ok && unreadable.error.code).toBe("CORRUPT_MISSION_DATA");

    db.prepare("UPDATE missions SET status = ? WHERE mission_id = ?").run("exploded", RECOVERY_MISSION_ID);
    const badStatus = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(!badStatus.ok && badStatus.error.code).toBe("CORRUPT_MISSION_STATUS");
    db.close();
    expect(ledger.LoadMission(AsMissionId("m-unknown")).ok).toBe(false);
  });

  it("keeps an approval request's scope document across reload and refuses to load one altered afterwards", (context) => {
    const { dir, ledger, mission } = Seeded(ScopeOf(context));
    const document: CanonicalValue = { revision: { objective: "Narrow scope", requiredTaskIds: ["t1"] } };
    const serialized = Canonicalize(document);
    if (!serialized.ok) throw new Error(serialized.error.message);
    const requested = Apply(
      OpenApprovalRequest(
        mission,
        {
          requestId: AsApprovalRequestId("req-1"),
          missionId: mission.missionId,
          revisionId: mission.currentRevisionId,
          requestedBy: COORDINATOR,
          actionKind: "mission_revision",
          scopeDigest: SHA256Hex(serialized.value),
          scopeDocument: document,
          targetRefs: ["rev-2"],
          rationale: "Narrow scope",
          blocking: false,
          singleUse: true,
          createdAtUtc: "2026-12-19T10:00:00.000Z",
          expiresAtUtc: null,
        },
        COORDINATOR,
        At(100),
      ),
    );
    Persist(ledger, requested);
    const reloaded = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(reloaded.ok && reloaded.value.approvalRequests["req-1"]?.scopeDocument).toEqual(document);

    const db = new DatabaseSync(join(dir, "rainbase.sqlite"));
    const row = db.prepare("SELECT payload_json FROM approval_requests WHERE request_id = ?").get("req-1") as { payload_json: string };
    const stored = JSON.parse(row.payload_json) as Record<string, unknown>;
    db.prepare("UPDATE approval_requests SET payload_json = ? WHERE request_id = ?").run(
      JSON.stringify({ ...stored, scopeDocument: { revision: { objective: "Widen scope", requiredTaskIds: ["t1", "t2"] } } }),
      "req-1",
    );
    db.close();
    const tampered = ledger.LoadMission(RECOVERY_MISSION_ID);
    expect(!tampered.ok && tampered.error.code).toBe("PERSISTED_CONSISTENCY_VIOLATION");
  });

  it("reports rows that violate foreign keys and refuses work once closed", (context) => {
    const scope = ScopeOf(context);
    const { dir, ledger } = Seeded(scope);
    expect(ledger.VerifyIntegrity().ok).toBe(true);
    const db = new DatabaseSync(join(dir, "rainbase.sqlite"));
    db.exec("PRAGMA foreign_keys = OFF;");
    const row = db.prepare("SELECT * FROM tasks WHERE mission_id = ? LIMIT 1").get(RECOVERY_MISSION_ID) as Record<string, string | number | null>;
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO tasks (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
      ...columns.map((column) => (column === "mission_id" ? "m-orphan" : row[column] ?? null)),
    );
    db.close();
    const verified = ledger.VerifyIntegrity();
    expect(!verified.ok && verified.error.code).toBe("LEDGER_FOREIGN_KEY_VIOLATION");

    const closing = OpenLedger(scope, scope.DataDir("rainbase-ledger-closed-"));
    closing.Close();
    const created = Apply(InitializeMission(RecoveryMissionInput(), HUMAN, At(0)));
    const event = created.events.at(-1);
    if (event === undefined) throw new Error("no event");
    const afterClose = closing.CommitChange(created, event);
    expect(!afterClose.ok && afterClose.error.code).toBe("LEDGER_CLOSED");
    expect(!closing.LoadMission(RECOVERY_MISSION_ID).ok && closing.LoadMission(RECOVERY_MISSION_ID)).toMatchObject({ ok: false });
  });
});
