export interface SqliteVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export const MINIMUM_SQLITE_VERSION: SqliteVersion = { major: 3, minor: 51, patch: 3 };

export type SqliteVersionCheck =
  | { readonly status: "supported"; readonly version: SqliteVersion }
  | { readonly status: "unsupported"; readonly version: SqliteVersion; readonly minimum: SqliteVersion }
  | { readonly status: "unparseable"; readonly reported: string };

const VERSION_PATTERN = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
const DECIMAL_RADIX = 10;

function ParseSqliteVersion(reported: string): SqliteVersion | undefined {
  const match = VERSION_PATTERN.exec(reported);
  if (match === null) {
    return undefined;
  }
  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined || patch === undefined) {
    return undefined;
  }
  return {
    major: Number.parseInt(major, DECIMAL_RADIX),
    minor: Number.parseInt(minor, DECIMAL_RADIX),
    patch: Number.parseInt(patch, DECIMAL_RADIX),
  };
}

function CompareSqliteVersions(left: SqliteVersion, right: SqliteVersion): number {
  return Math.sign(left.major - right.major) || Math.sign(left.minor - right.minor) || Math.sign(left.patch - right.patch);
}

export function CheckSqliteVersion(reported: string): SqliteVersionCheck {
  const version = ParseSqliteVersion(reported);
  if (version === undefined) {
    return { status: "unparseable", reported };
  }
  if (CompareSqliteVersions(version, MINIMUM_SQLITE_VERSION) < 0) {
    return { status: "unsupported", version, minimum: MINIMUM_SQLITE_VERSION };
  }
  return { status: "supported", version };
}
