import { expect, test } from "vitest";
import { prepareBugCandidate, decodeChanges, reconcilePull } from "./bug-candidate";
const regression = {
  baseSha: "a".repeat(40),
  head: "b".repeat(40),
  profile: "unit",
  testDigest: "d".repeat(64),
  baseTestDigest: "d".repeat(64),
  assertion: "missing-image",
  baseResult: "assertion-failed",
  candidateResult: "passed",
  assertions: 2,
  neighboursPassed: true,
  buildPassed: true,
};
test("regression must isolate a real failure and preserve tests", () => {
  const validate = (patch: object) =>
    prepareBugCandidate({ ...regression, ...patch }, regression.baseSha, "unit");
  expect(validate({})).toHaveLength(64);
  for (const patch of [
    { baseResult: "passed" },
    { baseResult: "setup" },
    { baseTestDigest: "f".repeat(64) },
    { assertions: 0 },
    { profile: "other" },
    { buildPassed: false },
    { neighboursPassed: false },
    { head: regression.baseSha },
  ])
    expect(() => validate(patch)).toThrow();
});
test("git modes, renames, unusual paths and removed tests fail closed", () => {
  const line = ":100644 100644 aaaaaaa bbbbbbb M\0";
  expect(decodeChanges(line + "a b\0")).toEqual([{ path: "a b", status: "modified" }]);
  for (const prefix of [line.replace("100644", "120000"), line.replace("M", "R"), line.replace("M", "D")])
    expect(() => decodeChanges(prefix + "a\0")).toThrow();
});
test("lost publication can only reconcile an exact existing PR", () => {
  const target = {
    repository: "org/shop",
    branch: "bug/1",
    head: regression.head,
    baseSha: regression.baseSha,
    issue: 9,
  };
  const repo = { full_name: "org/shop" };
  const pull = {
    number: 11,
    state: "open",
    body: "Refs #9.",
    head: { ref: target.branch, sha: target.head, repo },
    base: { ref: "main", sha: target.baseSha, repo },
  };
  expect(reconcilePull([pull], target)).toBe(11);
  for (const rows of [[], [pull, pull], [{ ...pull, state: "closed" }], [{ ...pull, body: "Refs #90." }]])
    expect(() => reconcilePull(rows, target)).toThrow();
});
