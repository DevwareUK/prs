import { test, expect } from "vitest";
import { realpathSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rankBugs } from "./bug-selection";
import { claimBug } from "./bug-journal";
import { policyDay } from "./bug-policy";

test("rank by severity, age and issue number", () => {
  const row = (issue: number, severity: string, confirmedAt: string) => ({
    handoff: { issue, observation: { severity } },
    confirmedAt,
  });
  expect(
    rankBugs([
      row(1, "low", "2026-01-01"),
      row(2, "medium", "2026-01-02"),
      row(4, "medium", "2026-01-01"),
      row(3, "medium", "2026-01-01"),
    ]).map((r) => r.handoff.issue),
  ).toEqual([3, 4, 2, 1]);
});
test("one owner per issue and quota, including replays and the London clock change", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "bug-state-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const day = policyDay(new Date("2026-10-25T00:30:00Z"), "Europe/London");
  expect(policyDay(new Date("2026-10-25T01:30:00Z"), "Europe/London")).toBe(day);
  const args = {
    repository: "org/shop",
    day,
    issue: 5,
    fingerprint: "gallery",
    binding: "0".repeat(64),
    dailyLimit: 1,
  };
  const first = claimBug(cwd, root, args);
  expect(first.status).toBe("claimed");
  expect(claimBug(cwd, root, args)).toMatchObject({
    status: "held",
    reason: "reconcile",
    attempt: first.attempt,
  });
  expect(claimBug(cwd, root, { ...args, issue: 6, fingerprint: "new" }).status).toBe("held");
  expect(claimBug(cwd, root, { ...args, day: "2026-10-26" }).status).toBe("held");
  const alias = join(root, "alias");
  symlinkSync(root, alias);
  expect(() => claimBug(cwd, alias, args)).toThrow();
  expect(() => claimBug(cwd, cwd, args)).toThrow();
});
