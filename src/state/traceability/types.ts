import type { Digest, MissionId, SnapshotId } from "../ids.ts";

export type TraceNodeKind =
  | "source_evidence"
  | "requirement"
  | "property"
  | "spec_revision"
  | "model_element"
  | "implementation_symbol"
  | "test_case"
  | "verification_result"
  | "finding"
  | "change_candidate";

export type TraceLinkKind =
  | "derived_from"
  | "formalized_by"
  | "implemented_by"
  | "validated_by"
  | "counterexample_for"
  | "modified_by";

export type TraceLinkStatus = "current" | "stale" | "superseded";

export interface SourceBinding {
  readonly snapshotId: SnapshotId;
  readonly filePath: string;
  readonly blobDigest: Digest;
  readonly lineHint?: number;
}

export interface ImplementationBinding {
  readonly commitSha: string;
  readonly filePath: string;
  readonly symbolName: string;
}

export interface TraceNode {
  readonly nodeId: string;
  readonly missionId: MissionId;
  readonly kind: TraceNodeKind;
  readonly label: string;
  readonly snapshotId: SnapshotId | null;
  readonly specRevisionId: string | null;
  readonly sourceBinding: SourceBinding | null;
  readonly implementationBinding: ImplementationBinding | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAtUtc: string;
}

export interface TraceLink {
  readonly linkId: string;
  readonly missionId: MissionId;
  readonly kind: TraceLinkKind;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly status: TraceLinkStatus;
  readonly staleReason: string | null;
  readonly createdAtUtc: string;
}

export interface TraceGraph {
  readonly missionId: MissionId;
  readonly nodes: Readonly<Record<string, TraceNode>>;
  readonly links: Readonly<Record<string, TraceLink>>;
}

export interface TraceCoverageGap {
  readonly nodeId: string;
  readonly kind: TraceNodeKind;
  readonly label: string;
  readonly missingEdgeKinds: readonly TraceLinkKind[];
  readonly staleLinkIds: readonly string[];
}
