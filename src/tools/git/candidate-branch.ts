import { createHash } from "node:crypto";

const BRANCH_PREFIX = "refs/heads/rainbase/change-";
const BRANCH_SLUG_LENGTH = 40;
const BRANCH_HASH_LENGTH = 12;
const UNSAFE_BRANCH_CHARACTERS = /[^A-Za-z0-9_-]+/g;

export function CandidateBranchRef(changeId: string): string {
  const slug = changeId.replace(UNSAFE_BRANCH_CHARACTERS, "-").replace(/^-+|-+$/g, "").slice(0, BRANCH_SLUG_LENGTH);
  const hash = createHash("sha256").update(changeId).digest("hex").slice(0, BRANCH_HASH_LENGTH);
  return `${BRANCH_PREFIX}${slug.length > 0 ? `${slug}-` : ""}${hash}`;
}
