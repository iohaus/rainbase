import { describe, expect, it } from "vitest";
import { CheckSqliteVersion, MINIMUM_SQLITE_VERSION } from "../../src/persistence/sqlite-version.ts";

describe("CheckSqliteVersion", () => {
  it("accepts the minimum version exactly", () => {
    expect(CheckSqliteVersion("3.51.3")).toEqual({ status: "supported", version: { major: 3, minor: 51, patch: 3 } });
  });

  it.each(["3.51.4", "3.52.0", "4.0.0"])("accepts %s, newer in one component", (reported) => {
    expect(CheckSqliteVersion(reported).status).toBe("supported");
  });

  it.each(["3.51.2", "3.50.99", "2.99.99"])("rejects %s, older in one component, and reports the minimum", (reported) => {
    expect(CheckSqliteVersion(reported)).toMatchObject({ status: "unsupported", minimum: MINIMUM_SQLITE_VERSION });
  });

  it("compares components as numbers, not text", () => {
    expect(CheckSqliteVersion("3.100.0").status).toBe("supported");
    expect(CheckSqliteVersion("3.9.9").status).toBe("unsupported");
  });

  it.each(["", "3.51", "3.51.3.1", "v3.51.3", " 3.51.3", "03.51.3", "99999.0.0"])("reports %j as unparseable", (reported) => {
    expect(CheckSqliteVersion(reported)).toEqual({ status: "unparseable", reported });
  });
});
