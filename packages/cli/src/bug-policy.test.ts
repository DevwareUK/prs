import { expect, test } from "vitest";
import { evaluateBugPolicy as decide } from "./bug-policy";

const day = "2026-12-27",
  repository = "org/shop",
  baseSha = "a".repeat(40),
  issue = 7;
const policy = {
  version: 1,
  repository,
  enabled: true,
  autoMerge: false,
  timeZone: "Europe/London",
  dailyLimit: 1,
  areas: { display: { risk: "low", paths: ["src/**"], profile: "unit" } },
  deniedPaths: ["src/private/**"],
  reviewers: [],
};
const observation = {
  version: 1,
  repository,
  issue,
  baseSha,
  area: "display",
  severity: "low",
  source: "github",
  fingerprint: "gallery",
  evidence: ["fixture:42"],
  observedAt: day + "T00:00:00Z",
};
const grant = { repository, day, issue, baseSha, actions: ["prepare"], caseReviewed: false };
const diff = [{ path: "src/page.ts", status: "modified" }];
const now = new Date(day + "T12:00:00Z");
test("permissions intersect and the entire change must fit one profile", () => {
  expect(decide(policy, grant, observation, diff, now)).toMatchObject({ action: "prepare", profile: "unit" });
  for (const path of ["src/../policy", "src/private/key", "outside", "src//test", "src/a\\b"])
    expect(decide(policy, grant, observation, [...diff, { path, status: "added" }], now).action).toBe("hold");
  expect(
    decide(
      policy,
      grant,
      observation,
      [{ ...diff[0], previousPath: "src/private/x", status: "renamed" }],
      now,
    ).action,
  ).toBe("hold");
  for (const patch of [{ enabled: false }, { repository: "other/repo" }, { extra: true }])
    expect(decide({ ...policy, ...patch }, grant, observation, diff, now).action).toBe("hold");
  for (const patch of [{ actions: [] }, { baseSha: "c".repeat(40) }, { day: "2026-12-26" }, { issue: 8 }])
    expect(decide(policy, { ...grant, ...patch }, observation, diff, now).action).toBe("hold");
  expect(decide(policy, grant, { ...observation, area: "payments" }, diff, now).action).toBe("investigate");
  expect(decide(policy, grant, { ...observation, severity: "medium" }, diff, now).action).toBe("review");
});
