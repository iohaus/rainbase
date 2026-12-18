import { createHash } from "node:crypto";

const BRANCH_PREFIX = "refs/heads/rainbase/change-";
const BRANCH_SLUG_LENGTH = 40;
const BRANCH_HASH_LENGTH = 12;
const UNSAFE_BRANCH_CHARACTERS = /[^A-Za-z0-9_-]+/g;

function TrimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charAt(start) === "-") {
    start += 1;
  }
  while (end > start && value.charAt(end - 1) === "-") {
    end -= 1;
  }
  return value.slice(start, end);
}

export function CandidateBranchRef(changeId: string): string {
  const slug = TrimDashes(changeId.replace(UNSAFE_BRANCH_CHARACTERS, "-")).slice(0, BRANCH_SLUG_LENGTH);
  const hash = createHash("sha256").update(changeId).digest("hex").slice(0, BRANCH_HASH_LENGTH);
  return `${BRANCH_PREFIX}${slug.length > 0 ? `${slug}-` : ""}${hash}`;
}
