import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CandidateBranchRef } from "../../src/tools/git/index.ts";
import { StripTrailingSlashes } from "../../src/tools/github/index.ts";

describe("Linear-time trimming", () => {
  it("strips only trailing slashes, including long adversarial runs", () => {
    expect(StripTrailingSlashes("https://api.github.com///")).toBe("https://api.github.com");
    expect(StripTrailingSlashes("https://sonarcloud.io")).toBe("https://sonarcloud.io");
    expect(StripTrailingSlashes("///")).toBe("");
    const adversarial = `${"/".repeat(200_000)}x`;
    expect(StripTrailingSlashes(adversarial)).toBe(adversarial);
    expect(StripTrailingSlashes(`x${"/".repeat(200_000)}`)).toBe("x");
  });

  it("keeps candidate branch names valid when the change id starts or ends with unsafe characters", () => {
    for (const changeId of [":change:", "---", "m-1:change:7", `${"-".repeat(10_000)}x`]) {
      const ref = CandidateBranchRef(changeId);
      expect(ref, changeId).not.toMatch(/change--|-{2,}[a-f0-9]{12}$/);
      expect(() => execFileSync("git", ["check-ref-format", ref]), changeId).not.toThrow();
    }
  });
});
