import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { UpdateProposal } from "@prs/contracts";
import type { validateReleaseCoverage } from "./release-coverage";
import type { Component } from "./update-inventory";
import { hash, npmPinPath, type Edit } from "./update-lifecycle-plan";
import { version, within } from "./update-security";

type Report = ReturnType<typeof validateReleaseCoverage>;
type Read = (path: string) => Buffer;

export function allowHeldNeighbour(edits: Edit[], held: UpdateProposal, reasons: string[]) {
  const affected = edits.filter((edit) => edit.path === held.path);
  return !affected.length || (held.state === "pending" && !reasons.includes("existing-preparation") &&
    affected.every((edit) => edit.proof && edit.ecosystem === held.ecosystem && edit.package !== held.package));
}

function patchOwners(components: Component[], manifest: string) {
  return new Set(components.flatMap((row) =>
    row.type === "composer-patch" && row.manifest === manifest && row.source ? [row.source] : []));
}

// Even a gap attributed to another lock must describe a real reviewed component.
function matchesInventory(report: Report, components: Component[]) {
  const claimed = new Set<string>();
  for (const gap of report.inventoryGaps) {
    if (claimed.has(gap.scope)) return false;
    claimed.add(gap.scope);
    if (gap.impact === "composer-patches") {
      const manifest = components.find((row) => row.type === "composer" && row.path === gap.scope)?.manifest;
      if (!manifest || !gap.packages || new Set(gap.packages).size !== gap.packages.length ||
          !isDeepStrictEqual(new Set(gap.packages), patchOwners(components, manifest))) return false;
    } else if (gap.reason === "unresolved-selector" &&
        !components.some((row) => row.type === "unresolved" && row.path === gap.scope)) return false;
  }
  return true;
}

function verifyPatches(report: Report, path: string, names: Map<string, string>, components: Component[], read: Read) {
  const directory = posix.dirname(path);
  const manifest = posix.join(directory, "composer.json");
  const owners = patchOwners(components, manifest);
  const declared = JSON.parse(read(manifest).toString()).extra?.patches ?? {};
  if (!isDeepStrictEqual(owners, new Set(Object.keys(declared))) ||
      (owners.size && !report.inventoryGaps.some((gap) => gap.scope === path && gap.impact === "composer-patches"))) return false;
  const patchLock = components.find((row) => row.type === "patch-lock" && row.manifest === manifest);
  if (!patchLock) return !owners.size;
  const locked = JSON.parse(read(patchLock.path).toString()).patches;
  if (!isDeepStrictEqual(owners, new Set(Object.keys(locked)))) return false;
  const used = new Set<string>();
  for (const owner of owners) {
    const entries = Object.entries(declared[owner]);
    const rows: any[] = locked[owner];
    if (!names.get(owner) || !entries.length || !Array.isArray(rows) || rows.length !== entries.length) return false;
    for (const [key, item] of entries) {
      const description = typeof item === "string" ? key : (item as any).description;
      const url = typeof item === "string" ? item : (item as any).url;
      const matches = rows.filter((row) => row.package === owner && row.description === description && row.url === url);
      if (!description || matches.length !== 1 || typeof url !== "string" || posix.isAbsolute(url) ||
          url.includes("\\") || posix.normalize(url) !== url || url.startsWith("../")) return false;
      const file = posix.join(directory, url);
      if (used.has(file) || !components.some((row) => row.type === "composer-patch" && row.source === owner &&
          row.manifest === manifest && row.path === file) || hash(read(file)) !== matches[0].sha256) return false;
      used.add(file);
    }
  }
  return true;
}

// Enumerate actual installation locations, including nested npm copies and
// Composer packages-dev. Bundled copies come from the signed site build scan.
function installations(lock: any, edit: Edit) {
  const entries: { path: string; installed: string; role: string }[] = [];
  if (edit.ecosystem === "npm") {
    for (const [path, row] of Object.entries<any>(lock.packages)) {
      if (path.split("node_modules/").pop() !== edit.package && row.name !== edit.package) continue;
      entries.push({ path, installed: row.version, role: row.dev ? "development" : "production" });
    }
  } else {
    if (!Array.isArray(lock.packages)) throw Error("Missing Composer packages");
    for (const section of ["packages", "packages-dev"]) {
      for (const row of lock[section] ?? []) if (row.name === edit.package)
        entries.push({ path: row.name, installed: row.version, role: section === "packages" ? "production" : "development" });
    }
  }
  return entries.filter(entry => !version(entry.installed) || edit.security!.findings.some(f =>
    within(entry.installed, f.affectedFrom, f.fixedFrom)));
}

function provenLocations(lock: any, edit: Edit) {
  if (!edit.security) return false;
  const pins = edit.security.findings[0].occurrences.filter(o => o.role !== "bundled");
  const actual = installations(lock, edit);
  return pins.length === 1 && actual.length === 1 && actual[0].path === pins[0].path &&
    actual[0].installed === pins[0].installed && actual[0].role === pins[0].role;
}

export function uncoveredLock(edit: Edit, updates: Edit[], components: Component[], read: Read, report: Report) {
  // A prebuilt artifact may contain the only remaining copy in its scope.
  for (const row of report.advisories) {
    if (row.ecosystem !== edit.ecosystem || row.path === edit.path) continue;
    if (row.security?.some(f => f.package === edit.package) &&
        !updates.some(other => other.path === row.path && other.package === edit.package && other.security))
      return row.path;
  }
  for (const { path, type } of components) {
    if (type !== edit.ecosystem || path === edit.path) continue;
    try {
      for (const copy of installations(JSON.parse(read(path).toString()), edit)) {
        const covered = updates.some(other => other.path === path && other.package === edit.package &&
          other.lockedVersion === copy.installed && other.security && edit.security!.findings.every(f =>
            other.security!.findings.some(row => row.id === f.id && row.severity === f.severity &&
              row.source === f.source && within(other.targetVersion, f.fixedFrom, f.fixedUntil))));
        if (!covered) return path;
      }
    } catch {
      return path;
    }
  }
}

// Only immutable Git blobs can establish which entries the audit left unchecked.
// No workspace paths in the receipt are resolved on the filesystem.
export function verifyScopedBase(report: Report, edits: Edit[], bytes: Buffer, components: Component[], read: Read) {
  const { ecosystem, path, proof } = edits[0];
  if (!proof || hash(bytes) !== proof.baseSha256 || !matchesInventory(report, components)) return false;
  try {
    const base = JSON.parse(bytes.toString());
    if (edits.some(edit => edit.risk === "security" && !provenLocations(base, edit))) return false;
    if (ecosystem === "composer") {
      const matches = (row: { ecosystem: string; path: string }) => row.ecosystem === ecosystem && row.path === path;
      const lock = report.lockfiles.find(matches);
      const advisories = report.advisories.filter(matches);
      const entries = [...base.packages, ...(base["packages-dev"] ?? [])];
      const names = new Map<string, string>(entries.map((entry) => [entry.name, entry.version]));
      const owners = patchOwners(components, posix.join(posix.dirname(path), "composer.json"));
      if (!lock || advisories.length !== 1 || names.size !== lock.packageCount || entries.length !== names.size ||
          edits.some((e) => names.get(e.package) !== e.lockedVersion || owners.has(e.package) ||
            base.aliases?.some((alias: any) => alias.package === e.package))) return false;
      return verifyPatches(report, path, names, components, read) && [lock, ...advisories].every((row) =>
        row.gaps.every((g) => names.has(g.scope) && !edits.some((e) => e.package === g.scope)));
    }
    if (ecosystem !== "npm") return false;
    for (const edit of edits) {
      if (npmPinPath(base, edit) !== "node_modules/" + edit.package) continue;
      for (const group of groups) {
        const spec = base.packages[""][group]?.[edit.package];
        if (spec && (/^npm:/.test(spec) || /^=?\s*v?\d+\.\d+\.\d+(?:[-+].*)?$/.test(spec.trim()))) return false;
      }
    }
    return verifyWorkspaces(report, path, bytes, base, edits, read);
  } catch {
    return false;
  }
}

const groups = ["dependencies", "devDependencies", "optionalDependencies"];
function sameIdentity(a: any, b: any) {
  return !a.link && a.resolved === undefined && a.name === b.name && a.version === b.version &&
    [...groups, "peerDependencies", "peerDependenciesMeta"].every((key) => isDeepStrictEqual(a[key] ?? {}, b[key] ?? {}));
}

function verifyWorkspaces(report: Report, path: string, bytes: Buffer, base: any, edits: Edit[],
  read: Read, ancestors = new Set<string>()): boolean {
  if (ancestors.has(path) || !Object.hasOwn(base.packages, "")) return false;
  const match = (row: { ecosystem: string; path: string }) => row.ecosystem === "npm" && row.path === path;
  const lock = report.lockfiles.find(match);
  const advisories = report.advisories.filter(match);
  const paths = Object.keys(base.packages).filter(Boolean);
  if (!lock || paths.length !== lock.packageCount || advisories.length !== 1 ||
      (lock.proof && lock.proof.baseSha256 !== hash(bytes))) return false;
  const directory = posix.dirname(path);
  const manifest = JSON.parse(read(posix.join(directory, "package.json")).toString());
  const root = base.packages[""];
  if (!sameIdentity(root, manifest) || !isDeepStrictEqual(root.workspaces, manifest.workspaces) ||
      (base.name !== undefined && root.name !== undefined && base.name !== root.name) ||
      (base.version !== undefined && base.version !== root.version)) return false;
  const local = new Map<string, string>();
  for (const group of groups) {
    for (const [name, spec] of Object.entries(manifest[group] ?? {})) {
      if (typeof spec !== "string") return false;
      if (!spec.startsWith("file:")) continue;
      if (local.has(name) && local.get(name) !== spec.slice(5)) return false;
      local.set(name, spec.slice(5));
    }
  }
  const links = report.workspaces?.filter((w) => w.path === path) ?? [];
  const byLocation = new Map(links.map((w) => [w.location, w]));
  if (links.length !== byLocation.size) return false;
  const linked = new Set<string>();
  for (const alias of paths.filter((p) => base.packages[p].link === true)) {
    const link = base.packages[alias];
    const target = link.resolved;
    const entry = base.packages[target];
    const ref = byLocation.get(alias);
    const dir = byLocation.get(target);
    if (!ref || !dir || !entry || !target || target.startsWith("/") || target.includes("\\") ||
        posix.normalize(target) !== target || target.split("/").includes("node_modules") ||
        alias !== "node_modules/" + ref.name || (link.name !== undefined && link.name !== ref.name) ||
        (link.version !== undefined && link.version !== ref.version) ||
        ref.target !== posix.join(directory, target, "package-lock.json") || ref.target.startsWith("../") ||
        ref.target !== dir.target || ref.name !== dir.name || ref.version !== dir.version ||
        entry.name !== ref.name || entry.version !== ref.version ||
        edits.some((e) => e.package === ref.name)) return false;
    const patterns: string[] = manifest.workspaces?.packages ?? manifest.workspaces ?? [];
    if (local.has(ref.name) ? local.get(ref.name) !== target :
      !patterns.some((p) => !p.startsWith("!") && posix.matchesGlob(target, p)) ||
      patterns.some((p) => p.startsWith("!") && posix.matchesGlob(target, p.slice(1)))) return false;
    local.delete(ref.name);
    const childBytes = read(ref.target);
    const child = JSON.parse(childBytes.toString());
    if (!sameIdentity(entry, child.packages[""]) ||
        !verifyWorkspaces(report, ref.target, childBytes, child, edits, read, new Set([...ancestors, path]))) return false;
    linked.add(alias);
    linked.add(target);
  }
  if (local.size || linked.size !== byLocation.size || paths.some((p) => !linked.has(p) &&
      (!p.startsWith("node_modules/") || base.packages[p].resolved?.startsWith("file:")))) return false;
  return [lock, ...advisories].every((row) =>
    row.gaps.length === linked.size && new Set(row.gaps.map((gap) => gap.scope)).size === linked.size &&
    row.gaps.every((gap) => gap.reason === "unsupported-source" && linked.has(gap.scope)));
}
