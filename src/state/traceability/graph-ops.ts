import { Err, MakeError, Ok, type Result } from "../result.ts";
import type { MissionId, SnapshotId } from "../ids.ts";
import type {
  TraceCoverageGap,
  TraceGraph,
  TraceLink,
  TraceLinkKind,
  TraceNode,
} from "./types.ts";

const FULL_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

export function CreateTraceGraph(missionId: MissionId): TraceGraph {
  return {
    missionId,
    nodes: {},
    links: {},
  };
}

export function AddTraceNode(graph: TraceGraph, node: TraceNode): Result<TraceGraph> {
  if (node.missionId !== graph.missionId) {
    return Err(MakeError("invalid_input", "TRACE_MISSION_MISMATCH", "Trace node missionId does not match graph"));
  }
  if (graph.nodes[node.nodeId] !== undefined) {
    return Err(MakeError("domain_outcome", "TRACE_NODE_EXISTS", `Trace node ${node.nodeId} already exists`));
  }
  if (node.kind === "source_evidence" && node.sourceBinding === null) {
    return Err(
      MakeError("invalid_input", "MISSING_SOURCE_BINDING", "source_evidence node requires snapshotId, filePath, and blobDigest"),
    );
  }
  if (node.kind === "implementation_symbol") {
    if (node.implementationBinding === null) {
      return Err(
        MakeError(
          "invalid_input",
          "MISSING_IMPLEMENTATION_BINDING",
          "implementation_symbol node requires commitSha, filePath, and symbolName",
        ),
      );
    }
    if (!FULL_COMMIT_SHA_PATTERN.test(node.implementationBinding.commitSha)) {
      return Err(
        MakeError("invalid_input", "INVALID_IMPLEMENTATION_COMMIT", "implementation_symbol commitSha must be a 40-char hex SHA"),
      );
    }
  }
  return Ok({
    ...graph,
    nodes: {
      ...graph.nodes,
      [node.nodeId]: node,
    },
  });
}

export function AddTraceLink(graph: TraceGraph, link: TraceLink): Result<TraceGraph> {
  if (link.missionId !== graph.missionId) {
    return Err(MakeError("invalid_input", "TRACE_MISSION_MISMATCH", "Trace link missionId does not match graph"));
  }
  if (graph.links[link.linkId] !== undefined) {
    return Err(MakeError("domain_outcome", "TRACE_LINK_EXISTS", `Trace link ${link.linkId} already exists`));
  }
  if (graph.nodes[link.fromNodeId] === undefined || graph.nodes[link.toNodeId] === undefined) {
    return Err(
      MakeError("invalid_input", "TRACE_ENDPOINT_MISSING", "Trace link endpoints must reference existing nodes"),
    );
  }
  if (link.fromNodeId === link.toNodeId) {
    return Err(MakeError("invalid_input", "TRACE_SELF_LINK", "Trace link cannot connect a node to itself"));
  }
  return Ok({
    ...graph,
    links: {
      ...graph.links,
      [link.linkId]: link,
    },
  });
}

export function InvalidateLinksForSnapshotAdvance(
  graph: TraceGraph,
  newSnapshotId: SnapshotId,
  reason: string,
): { readonly graph: TraceGraph; readonly invalidatedLinkIds: readonly string[] } {
  const updatedLinks: Record<string, TraceLink> = {};
  const invalidatedLinkIds: string[] = [];

  for (const linkId of Object.keys(graph.links).sort((left, right) => left.localeCompare(right))) {
    const link = graph.links[linkId];
    if (link === undefined) {
      continue;
    }
    const fromNode = graph.nodes[link.fromNodeId];
    const toNode = graph.nodes[link.toNodeId];
    const fromSnap = fromNode?.snapshotId ?? fromNode?.sourceBinding?.snapshotId ?? null;
    const toSnap = toNode?.snapshotId ?? toNode?.sourceBinding?.snapshotId ?? null;
    const touchesPriorSnapshot =
      (fromSnap !== null && fromSnap !== newSnapshotId) || (toSnap !== null && toSnap !== newSnapshotId);

    if (link.status === "current" && touchesPriorSnapshot) {
      updatedLinks[linkId] = {
        ...link,
        status: "stale",
        staleReason: reason,
      };
      invalidatedLinkIds.push(linkId);
    } else {
      updatedLinks[linkId] = link;
    }
  }

  return {
    graph: {
      ...graph,
      links: updatedLinks,
    },
    invalidatedLinkIds,
  };
}

export function InvalidateLinksForSpecRevision(
  graph: TraceGraph,
  newSpecRevisionId: string,
  reason: string,
): { readonly graph: TraceGraph; readonly supersededLinkIds: readonly string[] } {
  const updatedLinks: Record<string, TraceLink> = {};
  const supersededLinkIds: string[] = [];

  for (const linkId of Object.keys(graph.links).sort((left, right) => left.localeCompare(right))) {
    const link = graph.links[linkId];
    if (link === undefined) {
      continue;
    }
    const fromNode = graph.nodes[link.fromNodeId];
    const toNode = graph.nodes[link.toNodeId];
    const fromSpec = fromNode?.specRevisionId ?? null;
    const toSpec = toNode?.specRevisionId ?? null;
    const touchesPriorSpec =
      (fromSpec !== null && fromSpec !== newSpecRevisionId) || (toSpec !== null && toSpec !== newSpecRevisionId);

    if (link.status === "current" && touchesPriorSpec) {
      updatedLinks[linkId] = {
        ...link,
        status: "superseded",
        staleReason: reason,
      };
      supersededLinkIds.push(linkId);
    } else {
      updatedLinks[linkId] = link;
    }
  }

  return {
    graph: {
      ...graph,
      links: updatedLinks,
    },
    supersededLinkIds,
  };
}

export function FindCoverageGaps(graph: TraceGraph): readonly TraceCoverageGap[] {
  const gaps: TraceCoverageGap[] = [];
  const allLinks = Object.values(graph.links);

  for (const nodeId of Object.keys(graph.nodes).sort((left, right) => left.localeCompare(right))) {
    const node = graph.nodes[nodeId];
    if (node === undefined) {
      continue;
    }
    const requiredEdges: readonly TraceLinkKind[] =
      node.kind === "finding" || node.kind === "requirement" || node.kind === "property"
        ? ["validated_by"]
        : node.kind === "change_candidate"
          ? ["modified_by", "validated_by"]
          : [];

    if (requiredEdges.length === 0) {
      continue;
    }

    const incidentLinks = allLinks.filter((link) => link.fromNodeId === nodeId || link.toNodeId === nodeId);
    const currentKinds = new Set(incidentLinks.filter((l) => l.status === "current").map((l) => l.kind));
    const missingEdgeKinds = requiredEdges.filter((edgeKind) => !currentKinds.has(edgeKind));
    const staleLinkIds = incidentLinks
      .filter((l) => l.status !== "current")
      .map((l) => l.linkId)
      .sort((left, right) => left.localeCompare(right));

    if (missingEdgeKinds.length > 0 || staleLinkIds.length > 0) {
      gaps.push({
        nodeId: node.nodeId,
        kind: node.kind,
        label: node.label,
        missingEdgeKinds,
        staleLinkIds,
      });
    }
  }

  return gaps;
}
