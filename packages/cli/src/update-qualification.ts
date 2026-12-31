import { securityFirst } from "./update-security";
import type { Edit } from "./update-lifecycle-plan";

// Before publishing any issue evidence, reproduce each connected component.
// Keep failed groups visible. This diagnostic never authorizes a smaller PR.
export function qualifyGroups(
  updates: Edit[],
  links: { path: string; target: string }[],
  reproduce: (edits: Edit[]) => string,
) {
  const neighbours = new Map<string, Set<string>>();
  for (const { path, target } of links) {
    for (const [a, b] of [[path, target], [target, path]]) {
      if (!neighbours.has(a)) neighbours.set(a, new Set());
      neighbours.get(a)!.add(b);
    }
  }
  const ordered = [...updates].sort(securityFirst);
  const priority = new Set<string>();
  const seen = new Set<string>();
  const held: { issueKey: string; reasons: string[] }[] = [];
  for (const { path } of ordered) {
    if (seen.has(path)) continue;
    const component = new Set([path]);
    for (const node of component) {
      seen.add(node);
      for (const next of neighbours.get(node) ?? []) component.add(next);
    }
    const group = ordered.filter(edit => component.has(edit.path));
    if (group.some(edit => edit.risk === "security")) for (const node of component) priority.add(node);
    const scoped = group.every(edit => edit.proof && ["composer", "npm"].includes(edit.ecosystem));
    if (scoped) {
      try {
        reproduce(group);
        continue;
      } catch {
        // Solver errors can contain private registry and checkout information.
      }
    }
    const reason = scoped ? "group-reproduction-failed" : "missing-lock-proof";
    held.push(...group.map(({ issueKey }) => ({ issueKey, reasons: [reason] })));
  }
  const failed = new Set(held.map(row => row.issueKey));
  const passing = ordered.filter(edit => !failed.has(edit.issueKey));
  const required = passing.filter(edit => priority.has(edit.path));
  const optional = passing.filter(edit => !priority.has(edit.path));
  const eligible = [...required, ...optional];
  try {
    const tree = eligible.length ? reproduce(eligible) : null;
    return { updates: eligible, held, tree, ...(priority.size && held.length ? { requiresFreshEvidence: true } : {}) };
  } catch (error) {
    if (!required.length || !optional.length) throw error;
    // A new checkout and a new signed receipt are both required. Never
    // substitute this diagnostic tree during preparation or review.
    const tree = reproduce(required);
    held.push(...optional.map(({ issueKey }) => ({ issueKey, reasons: ["combined-reproduction-failed"] })));
    return { updates: required, held, tree, requiresFreshEvidence: true };
  }
}

// Include held major lines even when no patch qualifies. These are private
// review suggestions, never edits, approvals or GitHub writes.
type Finding = { package: string; lockedVersion: string; targetVersion?: string | null; status: string; evidence: string };
export function majorReviews(locks: { path: string; ecosystem: string; findings: Finding[] }[]) {
  const reviews = new Map<string, Finding & {path: string; ecosystem: string}>();
  for (const { path, ecosystem, findings } of locks) {
    for (const row of findings) {
      const from = /^v?(\d+)\.\d+\.\d+$/.exec(row.lockedVersion);
      const to = /^v?(\d+)\.\d+\.\d+$/.exec(row.targetVersion ?? "");
      if (!from || !to || Number(to[1]) <= Number(from[1]) || row.status !== "held") continue;
      const key = JSON.stringify([ecosystem, path, row.package, from[1], to[1]]);
      if (!reviews.has(key)) reviews.set(key, { ...row, path, ecosystem });
    }
  }
  return [...reviews.values()];
}

type GappedLock = { path: string; ecosystem: string; gaps: {scope: string}[] };
export function protectedGaps(report: { lockfiles: GappedLock[]; advisories: GappedLock[] }) {
  return [...report.lockfiles, ...report.advisories].flatMap(lock =>
    lock.gaps.map(({scope}) => ({
      path: lock.path,
      name: lock.ecosystem === "npm" ? scope.split("node_modules/").pop()! : scope,
    })),
  );
}
