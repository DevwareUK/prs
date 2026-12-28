import { test, expect } from "vitest";
import { mkdtempSync, realpathSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordBugOutcome, saveOutcome } from "./bug-outcome";

const binding = {
  repository: "org/demo",
  issue: 7,
  fixSha: "a".repeat(40),
  fingerprint: "grid",
  criterion: "renders",
};
const previous = { ...binding, state: "merged", since: "2025-01-01T00:00:00Z" };
const common = {
  version: 1,
  ...binding,
  observedAt: "2025-01-02T00:00:00Z",
  start: "2025-01-01T01:00:00Z",
  end: "2025-01-01T02:00:00Z",
  result: "pass",
  evidence: "fixture:layout",
};
const monitor = {
  ...common,
  source: "monitor",
  release: "b".repeat(40),
  included: true,
  coverage: "complete",
};
test.each([
  [{}, "verified"],
  [{ coverage: "unknown" }, "unknown"],
  [{ result: "rollback" }, "unverified"],
  [{ included: false }, "unknown"],
  [{ result: "unknown" }, "deployed"],
  [{ result: "fail" }, "recurrent"],
])("project observation %j -> %s", (changes, state) => {
  const result = recordBugOutcome(previous, { ...monitor, ...changes }, {});
  expect(result).toMatchObject({ state, issue: 7 });
  expect(result.action).toBe(
    state === "verified" ? "review-resolution" : state === "recurrent" ? "review-recurrence" : "wait",
  );
});
test("manual acceptance needs explicit policy, never implies deployment", () => {
  const manual = { ...common, source: "github", method: "reproduction" };
  expect(recordBugOutcome(previous, manual, {}).state).toBe("unknown");
  expect(recordBugOutcome(previous, manual, { manual: ["reproduction"] })).toMatchObject({
    state: "verified",
    production: false,
  });
  expect(recordBugOutcome(previous, null, {})).toMatchObject({ state: "merged", action: "wait" });
  expect(recordBugOutcome({ ...previous, state: "proposed" }, monitor, {}).state).toBe("proposed");
});
test("reject mismatches, stale and impossible evidence", () => {
  for (const delta of [
    { fixSha: "c".repeat(40) },
    { criterion: "other" },
    { issue: 5 },
    { start: monitor.end },
    { observedAt: previous.since },
    { start: "2024-12-31T00:00:00Z" },
    { body: "raw" },
  ])
    expect(() => recordBugOutcome(previous, { ...monitor, ...delta }, {})).toThrow();
});
test("one receipt per interval even on conflicting replay", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prs-outcome-")));
  const receipt = recordBugOutcome(previous, monitor, {});
  expect(saveOutcome(process.cwd(), dir, receipt)).toBe("recorded");
  expect(saveOutcome(process.cwd(), dir, receipt)).toBe("replay");
  expect(() =>
    saveOutcome(process.cwd(), dir, recordBugOutcome(previous, { ...monitor, result: "fail" }, {})),
  ).toThrow();
  expect(readdirSync(dir)).toHaveLength(1);
});
