import { isDeepStrictEqual } from "node:util";

type Entry = { name: string; dev: boolean; row: any };
type Entries = Map<string, Entry>;
const npmName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const composerName = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;
function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected lock changes outside approved transitive dependencies");
}

function entries(lock: any, npm: boolean) {
  const result: Entries = new Map();
  if (npm) {
    for (const [path, row] of Object.entries<any>(lock.packages)) {
      result.set(path, { name: path.split("node_modules/").pop()!, dev: !!row.dev, row });
    }
  } else {
    for (const section of ["packages", "packages-dev"]) {
      for (const row of lock[section] ?? []) {
        check(!result.has(row.name));
        result.set(row.name, { name: row.name, dev: section === "packages-dev", row });
      }
    }
  }
  return result;
}

function trusted(entry: Entry, npm: boolean, pin = false) {
  const { row, name } = entry;
  for (const field of npm ? ["dependencies", "optionalDependencies", "peerDependencies"] : ["require"]) {
    for (const spec of Object.values(row[field] ?? {})) {
      check(typeof spec === "string" && !/:|\/|\\|\bas\b/i.test(spec));
    }
  }
  check(!row.scripts && !row.hasInstallScript && !row.link && !row.alias);
  check(typeof row.version === "string" && /^v?\d+\.\d+\.\d+$/.test(row.version));
  if (npm) {
    const file = name.split("/").pop() + "-" + row.version + ".tgz";
    check(npmName.test(name) && (row.name === undefined || row.name === name));
    check(row.dev === undefined || typeof row.dev === "boolean");
    check(!row.inBundle && !row.extraneous && !row.hasShrinkwrap && !row.devOptional);
    check(row.resolved === "https://registry.npmjs.org/" + name + "/-/" + file);
    check(typeof row.integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(row.integrity));
  } else {
    const ref = row.source?.reference;
    check(composerName.test(name) && (pin || (row.type === "library" && !row.replace && !row.provide)));
    check(row.source?.type === "git" && typeof ref === "string" && /^[a-f0-9]{40}$/.test(ref));
    check(row.source.url.toLowerCase() === "https://github.com/" + name.toLowerCase() + ".git");
    check(row.dist?.type === "zip" && row.dist.reference === ref &&
      row.dist.url.toLowerCase() === "https://api.github.com/repos/" + name.toLowerCase() + "/zipball/" + ref);
  }
}

export function validateSecurityPin(npm: boolean, name: string, before: any, after: any) {
  for (const row of [before, after]) trusted({ name, row, dev: !!row.dev }, npm);
  check(npm ? before.integrity !== after.integrity : before.source.reference !== after.source.reference);
}

// npm prefers a nested copy to an ancestor's hoisted copy. A package name
// alone is insufficient evidence that a particular installation is needed.
function resolve(packages: Entries, path: string, name: string, npm: boolean) {
  if (!npm) return name;
  while (path) {
    const candidate = path + "/node_modules/" + name;
    if (packages.has(candidate)) return candidate;
    const index = path.lastIndexOf("/node_modules/");
    path = index < 0 ? "" : path.slice(0, index);
  }
  return "node_modules/" + name;
}

function validateSide(
  packages: Entries, other: Entries, roots: Set<string>, npm: boolean, exceptions: Record<string, string>,
) {
  const delta = new Set([...packages.keys()].filter((path) => !other.has(path)));
  if (!delta.size) return delta;
  const otherNames = new Set([...other.values()].map((entry) => entry.name));
  for (const path of delta) {
    const entry = packages.get(path)!;
    check(!otherNames.has(entry.name) && !Object.hasOwn(exceptions, entry.name));
    trusted(entry, npm);
  }

  // No unchanged package (including the root manifest) may gain or lose
  // a dependency as a side effect. Only follow edges inside the delta.
  const edges = new Map<string, string[]>();
  for (const [path, { row, dev }] of packages) {
    const fields = npm ? ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"] : ["require"];
    for (const field of fields) {
      for (const [name, spec] of Object.entries(row[field] ?? {})) {
        const target = resolve(packages, path, name, npm);
        if (!dev && (roots.has(path) || delta.has(path)) && field !== "devDependencies") {
          check(!packages.get(target)?.dev);
        }
        if (!delta.has(target)) continue;
        check((roots.has(path) || delta.has(path)) && field !== "devDependencies" && field !== "peerDependencies");
        check((npm ? npmName : composerName).test(name) && typeof spec === "string" && /^[0-9v~^.*xX<>=| ,+-]+$/.test(spec));
        check(packages.get(target)!.dev === dev);
        check(!fields.some((key) => Object.hasOwn(other.get(path)?.row[key] ?? {}, name)));
        const children = edges.get(path) ?? [];
        children.push(target);
        edges.set(path, children);
      }
    }
  }
  const seen = new Set(roots);
  for (const path of seen) for (const child of edges.get(path) ?? []) seen.add(child);
  for (const path of delta) check(seen.has(path));
  return delta;
}

export function validateTransitiveDelta(
  ecosystem: string, before: any, after: any, expected: any, roots: Set<string>, exceptions: Record<string, string>,
) {
  const npm = ecosystem === "npm";
  check(npm || ecosystem === "composer");
  const old = entries(before, npm), next = entries(after, npm);
  for (const path of roots) {
    const from = old.get(path)!, to = next.get(path)!;
    trusted(from, npm, true);
    trusted(to, npm, true);
    check(npm || (from.row.type === to.row.type && from.row.source.url === to.row.source.url));
  }
  const removed = validateSide(old, next, roots, npm, exceptions);
  const added = validateSide(next, old, roots, npm, exceptions);
  const candidate = structuredClone(after);
  if (npm) {
    for (const path of removed) delete expected.packages[path];
    for (const path of added) delete candidate.packages[path];
  } else {
    for (const section of ["packages", "packages-dev"]) {
      if (expected[section]) expected[section] = expected[section].filter((row: any) => !removed.has(row.name));
      if (candidate[section]) candidate[section] = candidate[section].filter((row: any) => !added.has(row.name));
    }
  }
  check(isDeepStrictEqual(expected, candidate));
}
