import type { UpdateProposal } from "@prs/contracts";
import type { validateReleaseCoverage } from "./release-coverage";

type Report = ReturnType<typeof validateReleaseCoverage>;
type Lock = Report["lockfiles"][number];
type Observation = Pick<Lock, "checkedCount" | "gaps">;

export function scopedInventory(report: Report, edit: UpdateProposal) {
  return report.inventoryGaps.every((gap) => {
    if (gap.impact === "infrastructure") {
      if (gap.packages) return false;
      if (gap.reason === "partial-inventory") return gap.scope === "host-and-private-runtime";
      return gap.reason === "unresolved-selector" && /^(?:[a-zA-Z0-9_@.-]+\/)*Dockerfile$/.test(gap.scope) &&
        !gap.scope.split("/").some((part) => part === "." || part === "..");
    }
    if (gap.impact === "composer-patches" && gap.reason === "patched-owners-manual" && gap.packages) {
      return report.lockfiles.some((lock) => lock.ecosystem === "composer" && lock.path === gap.scope) &&
        new Set(gap.packages).size === gap.packages.length &&
        (edit.path !== gap.scope || !gap.packages.includes(edit.package));
    }
    return false;
  });
}

// Gaps must enumerate the entire unchecked remainder. The lifecycle additionally
// reconciles every scope with the immutable lock before trusting these counts.
export function scopedObservation(lock: Lock, row: Observation, edit: UpdateProposal) {
  if (!lock.proof || !row.checkedCount || row.checkedCount + row.gaps.length !== lock.packageCount ||
      new Set(row.gaps.map((g) => g.scope)).size !== row.gaps.length) return false;
  return row.gaps.every(({ scope, reason }) => {
    if (edit.ecosystem === "composer") {
      return ["unresolved-version", "unsupported-source", "development-alias"].includes(reason) &&
        /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(scope) && scope !== edit.package;
    }
    return edit.ecosystem === "npm" && reason === "unsupported-source" &&
      scope !== edit.package && scope !== "node_modules/" + edit.package &&
      !scope.endsWith("/node_modules/" + edit.package);
  });
}

// Each local dependency must lead to a fresh comparison and an independent
// advisory record. A linked checkout can itself depend on other workspaces.
export function workspaceCoverage(report: Report, path: string, now: number, seen = new Set<string>()): boolean {
  if (seen.has(path)) return false;
  const match = (row: { ecosystem: string; path: string }) => row.ecosystem === "npm" && row.path === path;
  const lock = report.lockfiles.find(match);
  const advisories = report.advisories.filter(match);
  if (!lock || !lock.checkedCount || advisories.length !== 1 || advisories.some((row) =>
    row.resultRef === lock.comparison?.resultRef ||
    row.repository !== report.baseline.repository || row.revision !== report.baseline.revision ||
    !row.sources.length || Date.parse(row.observedAt) < Date.parse(report.startedAt) ||
    Date.parse(row.observedAt) > now)) return false;
  const links = report.workspaces?.filter((w) => w.path === path) ?? [];
  const locations = new Set(links.map((w) => w.location));
  if (links.length !== locations.size || [lock, ...advisories].some((row) =>
    !row.checkedCount || row.checkedCount + row.gaps.length !== lock.packageCount ||
    row.gaps.length !== locations.size || new Set(row.gaps.map((g) => g.scope)).size !== locations.size ||
    row.gaps.some((g) => g.reason !== "unsupported-source" || !locations.has(g.scope)))) return false;
  const next = new Set([...seen, path]);
  return [...new Set(links.map((w) => w.target))].every((target) => workspaceCoverage(report, target, now, next));
}
