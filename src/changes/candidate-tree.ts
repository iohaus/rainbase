import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { CheckedAdd, Err, MakeError, Ok, type Result } from "../state/index.ts";
import { RunGit, RunGitBytes } from "../tools/git/index.ts";
import {
  ComputeGitBlobId,
  REGULAR_FILE_MODES,
  SUBMODULE_MODE,
  SYMLINK_MODE,
  type BaseTreeEntry,
  type DiffViolation,
  type GitObjectFormat,
  type RegularFileMode,
  type ScannedEntry,
} from "./candidate-diff.ts";

export interface TreeLimits {
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxDepth: number;
}

export const DEFAULT_TREE_LIMITS: TreeLimits = {
  maxEntries: 50_000,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxDepth: 128,
};

export interface CandidateTreeScan {
  readonly entries: readonly ScannedEntry[];
  readonly violations: readonly DiffViolation[];
}

const OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const EXECUTABLE_FILE_MODE = 0o755;
const REGULAR_FILE_PERMISSIONS = 0o644;
const OWNER_EXECUTE_BIT = 0o100;
const BATCH_HEADER_OVERHEAD_BYTES = 256;
const NEWLINE = 0x0a;

export async function DetectObjectFormat(repoDir: string): Promise<Result<GitObjectFormat>> {
  const result = await RunGit(repoDir, ["rev-parse", "--show-object-format"]);
  if (!result.ok) {
    return result;
  }
  const format = result.value.trim();
  if (format !== "sha1" && format !== "sha256") {
    return Err(MakeError("integrity_failure", "UNKNOWN_OBJECT_FORMAT", `Unsupported git object format ${format}`));
  }
  return Ok(format);
}

export async function ResolveCommit(repoDir: string, commit: string): Promise<Result<string>> {
  if (!OBJECT_ID_PATTERN.test(commit)) {
    return Err(MakeError("invalid_input", "INVALID_COMMIT_SHA", "Commit must be a full lowercase hexadecimal object id", { commit }));
  }
  const result = await RunGit(repoDir, ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`]);
  if (!result.ok) {
    return Err(MakeError("invalid_input", "COMMIT_NOT_FOUND", `Commit ${commit} does not exist in the repository`));
  }
  const resolved = result.value.trim();
  if (resolved !== commit) {
    return Err(MakeError("integrity_failure", "COMMIT_RESOLUTION_MISMATCH", "Commit resolved to a different object", { commit, resolved }));
  }
  return Ok(resolved);
}

function ParseTreeRecord(record: string): BaseTreeEntry | null {
  const tab = record.indexOf("\t");
  if (tab < 0) {
    return null;
  }
  const [mode, type, objectId] = record.slice(0, tab).split(" ");
  const path = record.slice(tab + 1);
  if (objectId === undefined || !OBJECT_ID_PATTERN.test(objectId) || path.length === 0) {
    return null;
  }
  if (type === "blob" && (REGULAR_FILE_MODES as readonly string[]).includes(mode ?? "")) {
    return { kind: "file", path, mode: mode as RegularFileMode, objectId };
  }
  if (type === "blob" && mode === SYMLINK_MODE) {
    return { kind: "symlink", path, objectId };
  }
  if (type === "commit" && mode === SUBMODULE_MODE) {
    return { kind: "submodule", path, objectId };
  }
  return null;
}

export async function ReadBaseTree(repoDir: string, commit: string, limits: TreeLimits = DEFAULT_TREE_LIMITS): Promise<Result<readonly BaseTreeEntry[]>> {
  const listing = await RunGit(repoDir, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (!listing.ok) {
    return listing;
  }
  const entries: BaseTreeEntry[] = [];
  for (const record of listing.value.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const entry = ParseTreeRecord(record);
    if (entry === null) {
      return Err(MakeError("integrity_failure", "UNSUPPORTED_TREE_ENTRY", "Base tree contains an entry Rainbase cannot represent", { record: record.slice(0, 200) }));
    }
    entries.push(entry);
    if (entries.length > limits.maxEntries) {
      return Err(MakeError("resource_limit", "TREE_TOO_LARGE", `Base tree has more than ${String(limits.maxEntries)} entries`));
    }
  }
  return Ok(entries);
}

function ResolveInside(rootDir: string, path: string): Result<string> {
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment.toLowerCase() === ".git")) {
    return Err(MakeError("integrity_failure", "UNSAFE_TREE_PATH", `Tree path ${path} is unsafe to materialize`));
  }
  const target = resolve(rootDir, ...segments);
  const rel = relative(rootDir, target);
  if (rel.startsWith("..") || rel.split(sep).join("/") !== path) {
    return Err(MakeError("integrity_failure", "UNSAFE_TREE_PATH", `Tree path ${path} escapes the export directory`));
  }
  return Ok(target);
}

function ParseBatchOutput(output: Buffer, expected: readonly string[]): Result<ReadonlyMap<string, Buffer>> {
  const objects = new Map<string, Buffer>();
  let offset = 0;
  for (const objectId of expected) {
    const headerEnd = output.indexOf(NEWLINE, offset);
    if (headerEnd < 0) {
      return Err(MakeError("integrity_failure", "TRUNCATED_OBJECT_STREAM", "git cat-file output ended early"));
    }
    const [id, type, sizeText] = output.subarray(offset, headerEnd).toString("utf8").split(" ");
    const size = Number(sizeText);
    if (id !== objectId || type !== "blob" || !Number.isSafeInteger(size) || size < 0) {
      return Err(MakeError("integrity_failure", "UNEXPECTED_OBJECT", `Expected blob ${objectId} from git cat-file`));
    }
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (output[contentEnd] !== NEWLINE) {
      return Err(MakeError("integrity_failure", "TRUNCATED_OBJECT_STREAM", `Blob ${objectId} is truncated`));
    }
    objects.set(objectId, output.subarray(contentStart, contentEnd));
    offset = contentEnd + 1;
  }
  return Ok(objects);
}

export async function ExportBaseTree(
  repoDir: string,
  base: readonly BaseTreeEntry[],
  targetDir: string,
  limits: TreeLimits = DEFAULT_TREE_LIMITS,
): Promise<Result<void>> {
  const blobIds = [...new Set(base.filter((entry) => entry.kind !== "submodule").map((entry) => entry.objectId))].sort((left, right) => left.localeCompare(right));
  let objects: ReadonlyMap<string, Buffer> = new Map();
  if (blobIds.length > 0) {
    const maxOutput = CheckedAdd(limits.maxTotalBytes, blobIds.length * BATCH_HEADER_OVERHEAD_BYTES, "exportOutputBytes");
    if (!maxOutput.ok) {
      return maxOutput;
    }
    const batch = await RunGitBytes(repoDir, ["cat-file", "--batch"], { input: `${blobIds.join("\n")}\n`, maxOutputBytes: maxOutput.value });
    if (!batch.ok) {
      return batch;
    }
    const parsed = ParseBatchOutput(batch.value, blobIds);
    if (!parsed.ok) {
      return parsed;
    }
    objects = parsed.value;
  }

  try {
    return MaterializeTree(resolve(targetDir), base, objects);
  } catch (error: unknown) {
    return Err(
      MakeError("persistence_failure", "TREE_EXPORT_FAILED", "Could not write the exported tree", {
        reason: error instanceof Error ? error.message : "unknown",
      }),
    );
  }
}

function MaterializeTree(rootDir: string, base: readonly BaseTreeEntry[], objects: ReadonlyMap<string, Buffer>): Result<void> {
  mkdirSync(rootDir, { recursive: true });
  const deferredLinks: { readonly target: string; readonly linkText: Buffer }[] = [];
  for (const entry of base) {
    const target = ResolveInside(rootDir, entry.path);
    if (!target.ok) {
      return target;
    }
    if (entry.kind === "submodule") {
      mkdirSync(target.value, { recursive: true });
      continue;
    }
    const content = objects.get(entry.objectId);
    if (content === undefined) {
      return Err(MakeError("integrity_failure", "MISSING_BLOB", `Blob ${entry.objectId} for ${entry.path} is missing`));
    }
    if (entry.kind === "symlink") {
      deferredLinks.push({ target: target.value, linkText: content });
      continue;
    }
    mkdirSync(resolve(target.value, ".."), { recursive: true });
    const mode = entry.mode === "100755" ? EXECUTABLE_FILE_MODE : REGULAR_FILE_PERMISSIONS;
    writeFileSync(target.value, content, { flag: "wx", mode });
    chmodSync(target.value, mode);
  }
  for (const link of deferredLinks) {
    mkdirSync(resolve(link.target, ".."), { recursive: true });
    symlinkSync(link.linkText, link.target);
  }
  return Ok(undefined);
}

function ReadRegularFileNoFollow(path: string, maxBytes: number): Result<Buffer> {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) {
      return Err(MakeError("integrity_failure", "NOT_A_REGULAR_FILE", `${path} changed type while reading`));
    }
    if (stat.size > maxBytes) {
      return Err(MakeError("resource_limit", "FILE_TOO_LARGE", `${path} exceeds ${String(maxBytes)} bytes`));
    }
    return Ok(readFileSync(descriptor));
  } catch (error: unknown) {
    return Err(
      MakeError("integrity_failure", "CANDIDATE_FILE_UNREADABLE", `Cannot read candidate file ${path}`, {
        reason: error instanceof Error ? error.message : "unknown",
      }),
    );
  } finally {
    if (descriptor !== null) {
      closeSync(descriptor);
    }
  }
}

function DecodeName(raw: Buffer): string | null {
  const decoded = raw.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(raw) ? decoded : null;
}

export function ScanCandidateTree(rootDir: string, format: GitObjectFormat, limits: TreeLimits = DEFAULT_TREE_LIMITS): Result<CandidateTreeScan> {
  try {
    return WalkCandidateTree(resolve(rootDir), format, limits);
  } catch (error: unknown) {
    return Err(
      MakeError("integrity_failure", "CANDIDATE_TREE_UNREADABLE", "Could not scan the candidate tree", {
        reason: error instanceof Error ? error.message : "unknown",
      }),
    );
  }
}

function WalkCandidateTree(root: string, format: GitObjectFormat, limits: TreeLimits): Result<CandidateTreeScan> {
  const entries: ScannedEntry[] = [];
  const violations: DiffViolation[] = [];
  const pending: { readonly dir: string; readonly prefix: string; readonly depth: number }[] = [{ dir: root, prefix: "", depth: 0 }];
  let visited = 0;
  let totalBytes = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      break;
    }
    if (current.depth > limits.maxDepth) {
      return Err(MakeError("resource_limit", "TREE_TOO_DEEP", `Candidate tree is deeper than ${String(limits.maxDepth)} levels`));
    }
    const names = readdirSync(current.dir, { encoding: "buffer" }).sort((left, right) => Buffer.compare(left, right));
    for (const rawName of names) {
      visited += 1;
      if (visited > limits.maxEntries) {
        return Err(MakeError("resource_limit", "TREE_TOO_LARGE", `Candidate tree has more than ${String(limits.maxEntries)} entries`));
      }
      const name = DecodeName(rawName);
      const fullPath = join(current.dir, rawName.toString("utf8"));
      if (name === null) {
        violations.push({ code: "NON_UTF8_PATH", path: `${current.prefix}${rawName.toString("hex")}`, detail: "path is not valid UTF-8" });
        continue;
      }
      const path = `${current.prefix}${name}`;
      if (name.toLowerCase() === ".git") {
        violations.push({ code: "GIT_METADATA", path, detail: "candidate trees cannot contain git metadata" });
        continue;
      }
      const stat = lstatSync(fullPath);
      if (stat.isDirectory()) {
        pending.push({ dir: fullPath, prefix: `${path}/`, depth: current.depth + 1 });
        continue;
      }
      if (stat.isSymbolicLink()) {
        const linkText = readlinkSync(fullPath, { encoding: "buffer" });
        entries.push({ kind: "symlink", path, objectId: ComputeGitBlobId(format, linkText) });
        continue;
      }
      if (!stat.isFile()) {
        violations.push({ code: "SPECIAL_FILE", path, detail: "candidate trees can contain only regular files and directories" });
        continue;
      }
      const content = ReadRegularFileNoFollow(fullPath, limits.maxFileBytes);
      if (!content.ok) {
        return content;
      }
      const nextTotal = CheckedAdd(totalBytes, content.value.byteLength, "candidateTreeBytes");
      if (!nextTotal.ok) {
        return nextTotal;
      }
      totalBytes = nextTotal.value;
      if (totalBytes > limits.maxTotalBytes) {
        return Err(MakeError("resource_limit", "TREE_TOO_LARGE", `Candidate tree exceeds ${String(limits.maxTotalBytes)} bytes`));
      }
      const mode: RegularFileMode = (stat.mode & OWNER_EXECUTE_BIT) !== 0 ? "100755" : "100644";
      entries.push({ kind: "file", path, mode, objectId: ComputeGitBlobId(format, content.value), content: content.value });
    }
  }
  return Ok({ entries, violations });
}
