import { posix } from "node:path";
import type { UpdateProposal } from "@prs/contracts";
import type { validateReleaseCoverage } from "./release-coverage";
import { hash, npmPinPath, type Edit } from "./update-lifecycle-plan";

type Report = ReturnType<typeof validateReleaseCoverage>;

export function allowHeldNeighbour(edits: Edit[], held: UpdateProposal, reasons: string[]) {
  const affected = edits.filter((edit) => edit.path === held.path);
  return !affected.length || (held.state === "pending" && !reasons.includes("existing-preparation") &&
    affected.every((edit) => edit.proof && edit.ecosystem === held.ecosystem && edit.package !== held.package));
}

// Only the immutable Git blob can establish which entries the audit left unchecked.
// No workspace paths in the receipt are resolved on the filesystem.
export function verifyScopedBase(report: Report, edits: Edit[], bytes: Buffer, patchOwners: string[],
  read: (path: string) => Buffer = () => { throw Error("No tracked workspace"); }) {
  const { ecosystem, path, proof } = edits[0];
  if (!proof || hash(bytes) !== proof.baseSha256) return false;
  const matches = (row: { ecosystem: string; path: string }) => row.ecosystem === ecosystem && row.path === path;
  const lock = report.lockfiles.find(matches);
  const advisories = report.advisories.filter(matches);
  if (!lock || !advisories.length) return false;
  const rows = [lock, ...advisories];
  try {
    const base = JSON.parse(bytes.toString());
    if (ecosystem === "composer") {
      const entries = [...base.packages, ...(base["packages-dev"] ?? [])];
      const names = new Map(entries.map((entry) => [entry.name, entry.version]));
      if (names.size !== lock.packageCount || entries.length !== names.size ||
          edits.some((e) => names.get(e.package) !== e.lockedVersion || patchOwners.includes(e.package))) return false;
      for (const gap of report.inventoryGaps) {
        if (gap.impact === "composer-patches" && gap.scope === path &&
            (gap.packages?.length !== new Set(patchOwners).size ||
              !gap.packages?.every((pkg) => patchOwners.includes(pkg) && names.has(pkg)))) return false;
      }
      return rows.every((row) => row.gaps.every((g) => names.has(g.scope) &&
        !edits.some((e) => e.package === g.scope)));
    }
    if (ecosystem !== "npm") return false;
    for (const edit of edits) npmPinPath(base, edit);
    return verifyWorkspaces(report, path, base, edits, read);
  } catch {
    return false;
  }
}

function verifyWorkspaces(report: Report, path: string, base: any, edits: Edit[],
  read: (path: string) => Buffer, ancestors = new Set<string>()): boolean {
  if (ancestors.has(path) || !Object.hasOwn(base.packages, "")) return false;
  const match = (row: { ecosystem: string; path: string }) => row.ecosystem === "npm" && row.path === path;
  const lock = report.lockfiles.find(match);
  const advisories = report.advisories.filter(match);
  const paths = Object.keys(base.packages).filter(Boolean);
  if (!lock || paths.length !== lock.packageCount || !advisories.length) return false;
  const links = report.workspaces?.filter((w) => w.path === path) ?? [];
  const byLocation = new Map(links.map((w) => [w.location, w]));
  if (links.length !== byLocation.size) return false;
  const linked = new Set<string>();
  for (const alias of paths.filter((p) => base.packages[p].link === true)) {
    const target = base.packages[alias].resolved;
    const entry = base.packages[target];
    const ref = byLocation.get(alias);
    const dir = byLocation.get(target);
    if (!ref || !dir || !entry || entry.link || !target || target.startsWith("/") ||
        target.split("/").includes("node_modules") || alias !== "node_modules/" + ref.name ||
        ref.target !== posix.join(posix.dirname(path), target, "package-lock.json") ||
        ref.target !== dir.target || ref.name !== dir.name || ref.version !== dir.version ||
        entry.name !== ref.name || entry.version !== ref.version ||
        edits.some((e) => e.package === ref.name)) return false;
    const child = JSON.parse(read(ref.target).toString());
    const root = child.packages[""];
    if (root.name !== ref.name || root.version !== ref.version ||
        !verifyWorkspaces(report, ref.target, child, edits, read, new Set([...ancestors, path]))) return false;
    linked.add(alias);
    linked.add(target);
  }
  if (linked.size !== byLocation.size) return false;
  return [lock, ...advisories].every((row) =>
    row.gaps.length === linked.size && new Set(row.gaps.map((gap) => gap.scope)).size === linked.size &&
    row.gaps.every((gap) => gap.reason === "unsupported-source" && linked.has(gap.scope)));
}
