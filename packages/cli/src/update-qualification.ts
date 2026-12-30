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
  const seen = new Set<string>();
  const held: { issueKey: string; reasons: string[] }[] = [];
  for (const { path } of updates) {
    if (seen.has(path)) continue;
    const component = new Set([path]);
    for (const node of component) {
      seen.add(node);
      for (const next of neighbours.get(node) ?? []) component.add(next);
    }
    const group = updates.filter(edit => component.has(edit.path));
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
  const eligible = updates.filter(edit => !failed.has(edit.issueKey));
  return { updates: eligible, held, tree: eligible.length ? reproduce(eligible) : null };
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
