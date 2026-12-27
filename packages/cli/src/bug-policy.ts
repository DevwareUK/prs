import { BugPolicyV1, BugGrant, BugDiff, BugObservationV1, bugSha } from "@prs/contracts";
import { execFileSync } from "node:child_process";

export function readBugPolicy(cwd: string, base: string, repository: string) {
  bugSha.parse(base);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const file = ".prs/bug-policy.json";
  if (
    git("rev-parse", "refs/remotes/origin/main") !== base ||
    !git("ls-tree", base, "--", file).startsWith("100644 blob ")
  )
    throw Error("Missing trusted policy or moved main");
  const policy = BugPolicyV1.parse(JSON.parse(git("show", base + ":" + file)));
  if (policy.repository !== repository) throw Error("Policy repository mismatch");
  return policy;
}

export function policyDay(now: Date, timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
export type BugDecision = {
  action: "prepare" | "investigate" | "review" | "hold";
  reasons: string[];
  profile?: string;
};
function matches(path: string, pattern: string) {
  return pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern;
}

export function evaluateBugPolicy(
  policy: unknown,
  grant: unknown,
  observation: unknown,
  diff: unknown,
  now = new Date(),
): BugDecision {
  const hold = (why: string): BugDecision => ({ action: "hold", reasons: [why] });
  const p = BugPolicyV1.safeParse(policy).data;
  const g = BugGrant.safeParse(grant).data;
  const o = BugObservationV1.safeParse(observation).data;
  if (!p?.enabled || !o || p.repository !== o.repository) return hold("disabled-or-invalid-policy");
  const area = Object.hasOwn(p.areas, o.area) ? p.areas[o.area] : undefined;
  if (!area || area.risk === "high" || ["critical", "high"].includes(o.severity))
    return { action: "investigate", reasons: ["sensitive-or-unclassified"] };
  if (
    !g ||
    !g.actions.includes("prepare") ||
    g.repository !== o.repository ||
    g.issue !== o.issue ||
    g.baseSha !== o.baseSha ||
    policyDay(now, p.timeZone) !== g.day
  )
    return hold("missing-scope");
  if (Date.parse(o.observedAt) > now.getTime() || (o.source === "monitor" && o.coverage !== "complete"))
    return hold("invalid-evidence");
  if ((area.risk === "medium" || o.severity === "medium") && !g.caseReviewed)
    return { action: "review", reasons: ["case-review-required"] };
  const files = BugDiff.safeParse(diff).data;
  if (
    !files ||
    files.some(
      (row) =>
        row.status === "mode" ||
        row.status === "deleted" ||
        [row.path, row.previousPath].some(
          (path) =>
            path !== undefined &&
            (/^(?:\.prs|\.github)(?:\/|$)/i.test(path) ||
              p.deniedPaths.some((rule) => matches(path, rule)) ||
              !area.paths.some((rule) => matches(path, rule))),
        ),
    )
  )
    return hold("outside-approved-paths");
  return { action: "prepare", profile: area.profile, reasons: [] };
}
