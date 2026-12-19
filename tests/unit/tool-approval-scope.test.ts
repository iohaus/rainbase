import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AsTaskId, Canonicalize, SHA256Hex } from "../../src/state/index.ts";
import { ComputeToolApprovalScope, type ToolApprovalScopeInput } from "../../src/tools/gateway/index.ts";

const BASE: ToolApprovalScopeInput = {
  actionKind: "create_pull_request",
  toolName: "github.open_pr",
  toolVersion: "2.0.0",
  taskId: AsTaskId("t1"),
  args: { branch: "fix/sq-1" },
  readPaths: ["/w/src/a.ts"],
  writePaths: ["/w/src/b.ts"],
  targetUrls: ["https://sonarcloud.io/api/issues"],
};

function DigestOf(input: ToolApprovalScopeInput): string {
  const scope = ComputeToolApprovalScope(input);
  if (!scope.ok) throw new Error(scope.error.message);
  return scope.value.scopeDigest;
}

describe("Tool approval scope", () => {
  it("does not depend on the order in which paths and URLs are listed", async () => {
    const paths = fc.uniqueArray(fc.stringMatching(/^\/w\/[a-z]{1,8}\.ts$/), { maxLength: 6 });
    await fc.assert(
      fc.property(paths, paths, fc.uniqueArray(fc.webUrl(), { maxLength: 4 }), (reads, writes, urls) => {
        const forward = DigestOf({ ...BASE, readPaths: reads, writePaths: writes, targetUrls: urls });
        const reversed = DigestOf({ ...BASE, readPaths: [...reads].reverse(), writePaths: [...writes].reverse(), targetUrls: [...urls].reverse() });
        expect(reversed).toBe(forward);
      }),
    );
  });

  it("changes with every consequential field, and never treats a read as a write", () => {
    const base = DigestOf(BASE);
    const variants: readonly ToolApprovalScopeInput[] = [
      { ...BASE, actionKind: "merge_pull_request" },
      { ...BASE, toolName: "github.other" },
      { ...BASE, toolVersion: "2.0.1" },
      { ...BASE, taskId: AsTaskId("t2") },
      { ...BASE, args: { branch: "fix/sq-2" } },
      { ...BASE, readPaths: [...BASE.readPaths, ...BASE.writePaths], writePaths: [] },
      { ...BASE, readPaths: [], writePaths: [...BASE.readPaths, ...BASE.writePaths] },
      { ...BASE, targetUrls: [] },
    ];
    const digests = variants.map(DigestOf);
    expect(digests).not.toContain(base);
    expect(new Set(digests).size).toBe(variants.length);
  });

  it("returns the exact document its digest is computed from, naming reads and writes separately", () => {
    const scope = ComputeToolApprovalScope(BASE);
    if (!scope.ok) throw new Error(scope.error.message);
    expect(scope.value).toMatchObject({ actionKind: "create_pull_request", targetRefs: ["t1"] });
    expect(scope.value.scopeDocument).toEqual({
      actionKind: "create_pull_request",
      args: { branch: "fix/sq-1" },
      readPaths: ["/w/src/a.ts"],
      targetUrls: ["https://sonarcloud.io/api/issues"],
      taskId: "t1",
      tool: "github.open_pr@2.0.0",
      writePaths: ["/w/src/b.ts"],
    });
    const serialized = Canonicalize(scope.value.scopeDocument);
    expect(serialized.ok && SHA256Hex(serialized.value)).toBe(scope.value.scopeDigest);
  });
});
