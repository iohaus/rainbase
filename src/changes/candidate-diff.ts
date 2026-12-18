import { createHash } from "node:crypto";
import { IsPathWithin, ParseRepositoryPath, type ChangedPathKind } from "../state/index.ts";

export type GitObjectFormat = "sha1" | "sha256";

export const REGULAR_FILE_MODES = ["100644", "100755"] as const;
export type RegularFileMode = (typeof REGULAR_FILE_MODES)[number];

export const SYMLINK_MODE = "120000";
export const SUBMODULE_MODE = "160000";

export type BaseTreeEntry =
  | { readonly kind: "file"; readonly path: string; readonly mode: RegularFileMode; readonly objectId: string }
  | { readonly kind: "symlink"; readonly path: string; readonly objectId: string }
  | { readonly kind: "submodule"; readonly path: string; readonly objectId: string };

export type ScannedEntry =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly mode: RegularFileMode;
      readonly objectId: string;
      readonly content: Buffer;
    }
  | { readonly kind: "symlink"; readonly path: string; readonly objectId: string };

export interface CandidateDiffEntry {
  readonly path: string;
  readonly kind: ChangedPathKind;
  readonly mode: RegularFileMode | null;
  readonly objectId: string | null;
  readonly content: Buffer | null;
}

export interface DiffViolation {
  readonly code: string;
  readonly path: string;
  readonly detail: string;
}

export interface CandidateDiff {
  readonly changes: readonly CandidateDiffEntry[];
  readonly violations: readonly DiffViolation[];
}

const GENERATED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "__pycache__",
  ".pytest_cache",
  ".venv",
]);

const GENERATED_SUFFIXES: readonly string[] = [".min.js", ".min.css", ".js.map", ".css.map", ".tsbuildinfo", ".pyc", ".class", ".o", ".so"];

export function ComputeGitBlobId(format: GitObjectFormat, content: Uint8Array): string {
  return createHash(format).update(`blob ${String(content.byteLength)}\0`).update(content).digest("hex");
}

export function IsGeneratedPath(path: string): boolean {
  const segments = path.toLowerCase().split("/");
  const name = segments[segments.length - 1] ?? "";
  return segments.slice(0, -1).some((segment) => GENERATED_DIRECTORIES.has(segment)) || GENERATED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function ByPath<T extends { readonly path: string }>(left: T, right: T): number {
  if (left.path < right.path) {
    return -1;
  }
  return left.path > right.path ? 1 : 0;
}

function CheckChangedPath(path: string, violations: DiffViolation[]): boolean {
  const parsed = ParseRepositoryPath(path);
  if (!parsed.ok || parsed.value !== path) {
    violations.push({ code: "NON_CANONICAL_PATH", path, detail: parsed.ok ? "path is not in canonical form" : parsed.error.message });
    return false;
  }
  if (IsGeneratedPath(path)) {
    violations.push({ code: "GENERATED_FILE", path, detail: "generated or build output files cannot be part of a candidate" });
    return false;
  }
  return true;
}

export function ComputeCandidateDiff(base: readonly BaseTreeEntry[], scanned: readonly ScannedEntry[]): CandidateDiff {
  const violations: DiffViolation[] = [];
  const changes: CandidateDiffEntry[] = [];
  const baseByPath = new Map<string, BaseTreeEntry>();
  const submodulePaths: string[] = [];
  for (const entry of base) {
    baseByPath.set(entry.path, entry);
    if (entry.kind === "submodule") {
      submodulePaths.push(entry.path);
    }
  }
  const scannedPaths = new Set<string>();

  for (const entry of [...scanned].sort(ByPath)) {
    scannedPaths.add(entry.path);
    if (submodulePaths.some((submodule) => IsPathWithin(entry.path, submodule))) {
      violations.push({ code: "SUBMODULE_MODIFIED", path: entry.path, detail: "files inside a submodule cannot be changed" });
      continue;
    }
    const previous = baseByPath.get(entry.path);
    if (entry.kind === "symlink") {
      if (previous === undefined) {
        violations.push({ code: "SYMLINK_INTRODUCED", path: entry.path, detail: "candidates cannot add symbolic links" });
      } else if (previous.kind !== "symlink") {
        violations.push({ code: "TYPE_CHANGED", path: entry.path, detail: "a file was replaced by a symbolic link" });
      } else if (previous.objectId !== entry.objectId) {
        violations.push({ code: "SYMLINK_CHANGED", path: entry.path, detail: "candidates cannot retarget symbolic links" });
      }
      continue;
    }
    if (previous?.kind === "symlink" || previous?.kind === "submodule") {
      violations.push({ code: "TYPE_CHANGED", path: entry.path, detail: `a ${previous.kind} was replaced by a file` });
      continue;
    }
    if (previous?.objectId === entry.objectId && previous.mode === entry.mode) {
      continue;
    }
    if (!CheckChangedPath(entry.path, violations)) {
      continue;
    }
    changes.push({
      path: entry.path,
      kind: previous === undefined ? "added" : "modified",
      mode: entry.mode,
      objectId: entry.objectId,
      content: entry.content,
    });
  }

  for (const entry of [...base].sort(ByPath)) {
    if (entry.kind === "submodule" || scannedPaths.has(entry.path)) {
      continue;
    }
    if (entry.kind === "symlink") {
      violations.push({ code: "SYMLINK_REMOVED", path: entry.path, detail: "candidates cannot remove symbolic links" });
      continue;
    }
    if (CheckChangedPath(entry.path, violations)) {
      changes.push({ path: entry.path, kind: "deleted", mode: null, objectId: null, content: null });
    }
  }

  return { changes: changes.sort(ByPath), violations: violations.sort(ByPath) };
}
