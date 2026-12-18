export const LEDGER_SCHEMA_VERSION = 1;

export const LEDGER_MIGRATION_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS missions (
  mission_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  current_revision_id TEXT NOT NULL,
  predecessor_json TEXT,
  session_json TEXT NOT NULL,
  waiting_on_json TEXT,
  block_reason TEXT,
  needs_human_decision INTEGER NOT NULL,
  final_report_artifact_id TEXT,
  budget_usage_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mission_revisions (
  revision_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  parent_revision_id TEXT,
  policy_id TEXT NOT NULL,
  crew_config_digest TEXT NOT NULL,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, revision_id)
);

CREATE TABLE IF NOT EXISTS policies (
  policy_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, policy_id)
);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  repository TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  tree_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, snapshot_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  task_key TEXT NOT NULL,
  created_in_revision TEXT NOT NULL,
  status TEXT NOT NULL,
  committed_artifact_id TEXT,
  fence_counter INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, task_id)
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  mission_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  dependency_task_id TEXT NOT NULL,
  PRIMARY KEY (mission_id, task_id, dependency_task_id),
  FOREIGN KEY (mission_id, task_id) REFERENCES tasks(mission_id, task_id),
  FOREIGN KEY (mission_id, dependency_task_id) REFERENCES tasks(mission_id, task_id)
);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  task_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  fence INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, attempt_id)
);

CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  status TEXT NOT NULL,
  active_attempt_id TEXT,
  PRIMARY KEY (mission_id, worker_id)
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  digest TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, artifact_id)
);

CREATE TABLE IF NOT EXISTS specifications (
  spec_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  snapshot_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  superseded INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, spec_id)
);

CREATE TABLE IF NOT EXISTS properties (
  property_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, property_id)
);

CREATE TABLE IF NOT EXISTS verifications (
  verification_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  property_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, verification_id)
);

CREATE TABLE IF NOT EXISTS findings (
  finding_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  status TEXT NOT NULL,
  outcome TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, finding_id)
);

CREATE TABLE IF NOT EXISTS changes (
  change_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  finding_id TEXT NOT NULL,
  status TEXT NOT NULL,
  candidate_commit TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, change_id)
);

CREATE TABLE IF NOT EXISTS external_operations (
  operation_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  operation_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, operation_id)
);

CREATE TABLE IF NOT EXISTS approval_requests (
  request_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  action_kind TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, request_id)
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  request_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, approval_id)
);

CREATE TABLE IF NOT EXISTS approval_uses (
  use_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  approval_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, use_id)
);

CREATE TABLE IF NOT EXISTS approval_revocations (
  revocation_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  approval_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, revocation_id)
);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  sequence INTEGER NOT NULL,
  revision_id TEXT NOT NULL,
  task_id TEXT,
  attempt_id TEXT,
  external_operation_id TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  kind TEXT NOT NULL,
  wall_clock_utc TEXT NOT NULL,
  monotonic_ms INTEGER NOT NULL,
  clock_source TEXT NOT NULL,
  incarnation_id TEXT NOT NULL,
  causation_id TEXT,
  approval_id TEXT,
  previous_status TEXT,
  next_status TEXT,
  payload_json TEXT NOT NULL,
  UNIQUE (mission_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_events_mission_seq ON events(mission_id, sequence);

CREATE TABLE IF NOT EXISTS trace_nodes (
  node_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  kind TEXT NOT NULL,
  snapshot_id TEXT,
  spec_revision_id TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, node_id)
);

CREATE TABLE IF NOT EXISTS trace_links (
  link_id TEXT NOT NULL,
  mission_id TEXT NOT NULL REFERENCES missions(mission_id),
  kind TEXT NOT NULL,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT NOT NULL,
  status TEXT NOT NULL,
  stale_reason TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (mission_id, link_id)
);

CREATE INDEX IF NOT EXISTS idx_trace_links_mission_status ON trace_links(mission_id, status);
`;
