import { existsSync, lstatSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Err, MakeError, Ok, type Result } from "../../state/index.ts";

function NormalizePrefix(prefix: string): string {
  const cleaned = prefix.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleaned === "" || cleaned === ".") {
    return "";
  }
  return cleaned.endsWith("/") ? cleaned : `${cleaned}/`;
}

function PathMatchesScope(relativePosixPath: string, allowedScopes: readonly string[]): boolean {
  if (allowedScopes.length === 0) {
    return false;
  }
  for (const scope of allowedScopes) {
    const normalizedScope = NormalizePrefix(scope);
    if (normalizedScope === "") {
      return true;
    }
    const exactMatch = normalizedScope.slice(0, -1);
    if (relativePosixPath === exactMatch || relativePosixPath.startsWith(normalizedScope)) {
      return true;
    }
  }
  return false;
}

const MAX_PATH_DEPTH = 256;

function HasSymlinkAncestor(rootDir: string, candidatePath: string): boolean {
  let current = candidatePath;
  for (let depth = 0; depth < MAX_PATH_DEPTH; depth += 1) {
    if (existsSync(current)) {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        return true;
      }
    }
    if (current === rootDir) {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
  return true;
}

export function ValidatePathWithinScope(
  workspaceRoot: string,
  targetPath: string,
  allowedScopes: readonly string[],
): Result<string> {
  if (targetPath.includes("\0") || targetPath.trim().length === 0) {
    return Err(
      MakeError("authorization_violation", "INVALID_TARGET_PATH", "Target path must be a non-empty string without null bytes", {
        targetPath,
      }),
    );
  }
  if (isAbsolute(targetPath)) {
    return Err(
      MakeError("authorization_violation", "ABSOLUTE_PATH_FORBIDDEN", "Tool paths must be relative to the workspace root", {
        targetPath,
      }),
    );
  }
  const resolvedRoot = resolve(workspaceRoot);
  const resolvedCandidate = resolve(resolvedRoot, targetPath);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return Err(
      MakeError("authorization_violation", "PATH_TRAVERSAL_DENIED", "Target path escapes workspace root", {
        targetPath,
      }),
    );
  }
  if (HasSymlinkAncestor(resolvedRoot, resolvedCandidate)) {
    return Err(
      MakeError("authorization_violation", "SYMLINK_ESCAPE_DENIED", "Target path traverses a symbolic link", {
        targetPath,
      }),
    );
  }
  const posixRel = rel.split(sep).join("/");
  if (!PathMatchesScope(posixRel, allowedScopes)) {
    return Err(
      MakeError("authorization_violation", "PATH_OUT_OF_SCOPE", `Path ${posixRel} is outside permitted scope`, {
        path: posixRel,
      }),
    );
  }
  return Ok(resolvedCandidate);
}

export function ValidateUrlWithinOrigins(
  rawUrl: string,
  taskAllowedOrigins: readonly string[],
  policyAllowedOrigins: readonly string[],
): Result<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Err(MakeError("invalid_input", "INVALID_URL", `Malformed URL: ${rawUrl}`));
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return Err(
      MakeError("authorization_violation", "DISALLOWED_URL_SCHEME", `URL scheme ${parsed.protocol} is forbidden`, {
        protocol: parsed.protocol,
      }),
    );
  }
  const normalizedTaskOrigins = new Set(
    taskAllowedOrigins.map((origin) => {
      try {
        return new URL(origin).origin;
      } catch {
        return "";
      }
    }),
  );
  const normalizedPolicyOrigins = new Set(
    policyAllowedOrigins.map((origin) => {
      try {
        return new URL(origin).origin;
      } catch {
        return "";
      }
    }),
  );
  if (!normalizedTaskOrigins.has(parsed.origin) || !normalizedPolicyOrigins.has(parsed.origin)) {
    return Err(
      MakeError("authorization_violation", "NETWORK_ORIGIN_DENIED", `Network origin ${parsed.origin} is not allowlisted`, {
        origin: parsed.origin,
      }),
    );
  }
  return Ok(parsed.toString());
}
