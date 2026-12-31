import { expect, it } from "vitest";
import { verifyScopedBase, allowHeldNeighbour, uncoveredLock } from "./update-base-proof";
import type { Component } from "./update-inventory";
import { hash } from "./update-lifecycle-plan";

function fixture(ecosystem = "npm") {
  const composer = ecosystem === "composer";
  const path = composer ? "composer.lock" : "app/package-lock.json";
  const edit = { path, ecosystem, package: composer ? "vendor/a" : "a", lockedVersion: "1.1.0",
    proof: { candidateSha256: "b".repeat(64), solverVersion: "11.0.0" } } as any;
  const lock = { path, ecosystem, packageCount: composer ? 2 : 3, checkedCount: 1,
    gaps: (composer ? ["vendor/b"] : ["node_modules/b", "../local"]).map(scope => ({ scope, reason: "unsupported-source" })) };
  const report = { lockfiles: [lock], advisories: [structuredClone(lock)], inventoryGaps: [] } as any;
  const files: Record<string, any> = {};
  const read = (file: string) => {
    if (!Object.hasOwn(files, file)) throw Error("Missing tracked file");
    return Buffer.from(typeof files[file] === "string" ? files[file] : JSON.stringify(files[file]));
  };
  const components: Component[] = [];
  const verify = () => {
    const bytes = read(path);
    edit.proof.baseSha256 = hash(bytes);
    return verifyScopedBase(report, [edit], bytes, components, read);
  };
  return { report, lock, files, edit, verify, read, components };
}

function composerFixture() {
  const setup = fixture("composer");
  const { files, report, components } = setup;
  const common = { owner: "web", manifest: "composer.json" };
  components.push({ ...common, type: "composer", path: "composer.lock" },
    { ...common, type: "patch-lock", path: "patches.lock.json" },
    { ...common, type: "composer-patch", path: "fix.patch", source: "vendor/b" });
  files["composer.lock"] = { packages: [{ name: "vendor/a", version: "1.1.0" }, { name: "vendor/b", version: "2.0.0" }] };
  files["composer.json"] = { extra: { patches: { "vendor/b": { Fix: "fix.patch" } } } };
  files["fix.patch"] = "patch content";
  files["patches.lock.json"] = { patches: { "vendor/b": [
    { package: "vendor/b", description: "Fix", url: "fix.patch", sha256: hash("patch content") },
  ] } };
  report.inventoryGaps = [{ scope: "composer.lock", impact: "composer-patches", reason: "patched-owners-manual", packages: ["vendor/b"] }];
  return setup;
}

it("checks composer names, locked versions and patch owners against the trusted inventory", () => {
  const { verify, edit, lock, components } = composerFixture();
  expect(verify()).toBe(true);
  components[2].source = "vendor/a";
  expect(verify()).toBe(false);
  components[2].source = "vendor/b";
  lock.gaps[0].scope = "vendor/missing";
  expect(verify()).toBe(false);
  lock.gaps[0].scope = "vendor/b";
  edit.lockedVersion = "1.2.0";
  expect(verify()).toBe(false);
});
it.each(["omitted", "duplicated", "declaration", "owner", "content", "undeclared", "alias", "advisory gap"])(
  "rejects unproven Composer coverage for %s", (kind) => {
    const { files, report, verify } = composerFixture();
    const rows = files["patches.lock.json"].patches["vendor/b"];
    if (kind === "omitted") report.inventoryGaps = [];
    if (kind === "duplicated") report.inventoryGaps.push(report.inventoryGaps[0]);
    if (kind === "declaration") files["composer.json"].extra.patches["vendor/b"].Fix = "another.patch";
    if (kind === "owner") rows[0].package = "vendor/a";
    if (kind === "content") files["fix.patch"] += "changed";
    if (kind === "undeclared") rows.push({ ...rows[0], description: "Other" });
    if (kind === "alias") files["composer.lock"].aliases = [{ package: "vendor/a" }];
    if (kind === "advisory gap") report.advisories[0].gaps[0].scope = "vendor/a";
    expect(verify()).toBe(false);
  },
);

it("allows only disjoint, proven same-lock holds without an existing preparation", () => {
  const { edit } = fixture();
  const held = { ...edit, package: "other", state: "pending" };
  expect(allowHeldNeighbour([edit], held, ["excluded"])).toBe(true);
  expect(allowHeldNeighbour([edit], held, ["existing-preparation"])).toBe(false);
  expect(allowHeldNeighbour([edit], { ...held, state: "open" }, [])).toBe(false);
  expect(allowHeldNeighbour([edit], edit, [])).toBe(false);
  expect(allowHeldNeighbour([{ ...edit, proof: undefined }], held, [])).toBe(false);
});

function workspaceFixture() {
  const setup = fixture();
  const { files, report, lock } = setup;
  const target = "local/package-lock.json";
  const root = { dependencies: { b: "file:../local" } };
  const local = { name: "b", version: "1.0.0", devDependencies: { c: "^2.0.0" }, peerDependencies: { c: "^2" } };
  files["app/package.json"] = structuredClone(root);
  files[lock.path] = { packages: { "": root, "node_modules/a": { version: "1.1.0" },
    "node_modules/b": { link: true, resolved: "../local" }, "../local": structuredClone(local) } };
  files["local/package.json"] = structuredClone(local);
  files[target] = { packages: { "": local, "node_modules/c": { version: "2.0.0" } } };
  report.workspaces = lock.gaps.map(({ scope }) => ({ path: lock.path, location: scope, target, name: "b", version: "1.0.0" }));
  const child = { path: target, ecosystem: "npm", packageCount: 1, checkedCount: 1, gaps: [] };
  report.lockfiles.push(child);
  report.advisories.push({ ...child });
  return setup;
}

it("follows workspace identity and observations on the audited revision", () => {
  const { report, lock, edit, verify, read } = workspaceFixture();
  expect(verify()).toBe(true);
  expect(verifyScopedBase(report, [edit], Buffer.concat([read(lock.path), Buffer.from(" ")]), [], read)).toBe(false);
  lock.packageCount++;
  expect(verify()).toBe(false);
  lock.packageCount--;
  lock.gaps[1].scope = "node_modules/a";
  expect(verify()).toBe(false);
  lock.gaps[1].scope = "../local";
  expect(verify()).toBe(true);
  report.workspaces[0].version = "1.0.1";
  expect(verify()).toBe(false);
  report.workspaces[0].version = "1.0.0";
  report.workspaces.pop();
  expect(verify()).toBe(false);
});

it.each(["missing manifest", "manifest name", "manifest version", "parent spec", "undeclared", "alias name",
  "directory spec", "directory source", "child spec", "child digest", "orphan", "unlinked file", "duplicate advisory"])(
  "rejects inconsistent tracked npm workspace evidence for %s", (kind) => {
    const { files, report, verify, lock } = workspaceFixture();
    const packages = files[lock.path].packages;
    if (kind === "missing manifest") delete files["local/package.json"];
    if (kind === "manifest name") files["local/package.json"].name = "other";
    if (kind === "manifest version") files["local/package.json"].version = "1.0.1";
    if (kind === "parent spec") files["app/package.json"].dependencies.b = "file:../other";
    if (kind === "undeclared") packages[""].dependencies = files["app/package.json"].dependencies = {};
    if (kind === "alias name") packages["node_modules/b"].name = "other";
    if (kind === "directory spec") packages["../local"].devDependencies.c = "^3.0.0";
    if (kind === "directory source") packages["../local"].resolved = "file:../other";
    if (kind === "child spec") files["local/package-lock.json"].packages[""].peerDependencies.c = "^3";
    if (kind === "child digest") report.lockfiles[1].proof = { baseSha256: "d".repeat(64) };
    if (kind === "orphan") { packages["../orphan"] = { name: "extra" }; lock.packageCount++; lock.checkedCount++; }
    if (kind === "unlinked file") packages["node_modules/a"].resolved = "file:../other";
    if (kind === "duplicate advisory") report.advisories.push(report.advisories[1]);
    expect(verify()).toBe(false);
  },
);

it("accepts an unpatched Composer project but holds a patch lock with undeclared owners", () => {
  const { files, report, components, verify } = composerFixture();
  files["composer.json"] = {};
  report.inventoryGaps = [];
  components.pop();
  expect(verify()).toBe(false);
  components.pop();
  expect(verify()).toBe(true);
});

it("checks the child manifest even when the workspace is declared by glob instead of a file dependency", () => {
  const { files, report, lock, verify } = workspaceFixture();
  const packages = files[lock.path].packages;
  files["app/package.json"] = packages[""] = { workspaces: ["packages/*"] };
  packages["node_modules/b"].resolved = "packages/b";
  packages["packages/b"] = packages["../local"];
  delete packages["../local"];
  for (const name of ["package-lock.json", "package.json"]) files["app/packages/b/" + name] = files["local/" + name];
  for (const row of [report.lockfiles, report.advisories]) {
    row[1].path = "app/packages/b/package-lock.json";
    row[0].gaps[1].scope = "packages/b";
  }
  report.workspaces[1].location = "packages/b";
  for (const w of report.workspaces) w.target = "app/packages/b/package-lock.json";
  expect(verify()).toBe(true);
  delete files["app/packages/b/package.json"];
  expect(verify()).toBe(false);
});

it("checks nested file dependencies even when a provider also declares them as peers", () => {
  const { files, report, lock, verify } = workspaceFixture();
  const child = files["local/package-lock.json"].packages;
  for (const row of [child[""], files["local/package.json"], files[lock.path].packages["../local"]]) {
    row.devDependencies.d = "file:../nested";
    row.peerDependencies.d = "^1.0.0";
  }
  child["node_modules/d"] = { link: true, resolved: "../nested" };
  child["../nested"] = { name: "d", version: "1.0.0" };
  files["nested/package.json"] = structuredClone(child["../nested"]);
  files["nested/package-lock.json"] = { packages: { "": structuredClone(child["../nested"]), "node_modules/c": { version: "2.0.0" } } };
  const path = "nested/package-lock.json";
  const locations = ["node_modules/d", "../nested"];
  for (const rows of [report.lockfiles, report.advisories]) {
    rows[1].packageCount = 3;
    rows[1].gaps = locations.map(scope => ({ scope, reason: "unsupported-source" }));
    rows.push({ ecosystem: "npm", path, checkedCount: 1, packageCount: 1, gaps: [] });
  }
  for (const location of locations) report.workspaces.push({ path: "local/package-lock.json", location, target: path, name: "d", version: "1.0.0" });
  expect(verify()).toBe(true);
  files["nested/package.json"].version = "1.0.1";
  expect(verify()).toBe(false);
});

it("rejects invented Docker selectors and Composer owners even for npm-only proposals", () => {
  const { verify, report, components } = workspaceFixture();
  const composer = composerFixture();
  components.push(...composer.components, { type: "unresolved", path: "docker/Dockerfile", owner: "web" });
  report.inventoryGaps.push(...composer.report.inventoryGaps,
    { scope: "docker/Dockerfile", impact: "infrastructure", reason: "unresolved-selector" });
  expect(verify()).toBe(true);
  report.inventoryGaps[1].scope = "invented/Dockerfile";
  expect(verify()).toBe(false);
  report.inventoryGaps[1].scope = "docker/Dockerfile";
  report.inventoryGaps[0].packages = ["other/owner"];
  expect(verify()).toBe(false);
});

it.each(["name", "version"])("rejects conflicting %s metadata in an alias or its target lock", (key) => {
  const { files, lock, verify } = workspaceFixture();
  const alias = files[lock.path].packages["node_modules/b"];
  alias[key] = "conflict";
  expect(verify()).toBe(false);
  delete alias[key];
  files["local/package-lock.json"][key] = "conflict";
  expect(verify()).toBe(false);
});

it.each(["1.1.0", "=1.1.0", "v1.1.0", "npm:other@^1"])(
  "holds a direct npm proposal for a fixed or aliased declaration %s without blocking an unrelated nested copy", (spec) => {
    const { files, lock, edit, verify } = workspaceFixture();
    const packages = files[lock.path].packages;
    files["app/package.json"].dependencies.a = packages[""].dependencies.a = spec;
    edit.targetVersion = "1.1.1";
    expect(verify()).toBe(false);
    packages["node_modules/a/node_modules/a"] = { version: "1.0.0" };
    edit.lockedVersion = "1.0.0";
    edit.targetVersion = "1.0.1";
    lock.packageCount++;
    lock.checkedCount++;
    expect(verify()).toBe(true);
  },
);

it("checks security installation roles and nested paths against tracked locks", () => {
  const { edit, verify, files, lock } = workspaceFixture();
  edit.risk = "security";
  const pin = { path: "node_modules/a", role: "production", installed: "1.1.0", candidate: "1.1.1" };
  edit.security = { findings: [{ occurrences: [pin], affectedFrom: "1.0.0", fixedFrom: "1.1.1" }] };
  expect(verify()).toBe(true);
  pin.role = "development";
  expect(verify()).toBe(false);
  pin.role = "production";
  pin.path = "node_modules/b/node_modules/a";
  expect(verify()).toBe(false);
  pin.path = "node_modules/a";
  files[lock.path].packages["node_modules/b/node_modules/a"] = { version: "1.0.9" };
  lock.packageCount++;
  expect(verify()).toBe(false);
});

it("fences an unreported affected or unrecognised workspace version", () => {
  const { edit, files, read, report } = workspaceFixture();
  const path = "local/package-lock.json";
  const components = [{ path, type: "npm", owner: "web" }];
  edit.security = { findings: [{ id: "CVE-2026-1234", affectedFrom: "1.0.0", fixedFrom: "1.1.1", fixedUntil: "2.0.0" }] };
  expect(uncoveredLock(edit, [edit], components, read, report)).toBeUndefined();
  for (const version of ["1.0.1", "1.1.1-rc.1"]) {
    files[path].packages["node_modules/a"] = { version };
    expect(uncoveredLock(edit, [edit], components, read, report)).toBe(path);
  }
});

it("holds a related workspace finding even when the lock no longer includes its bundled copy", () => {
  const { edit, files, read, report } = workspaceFixture();
  const path = "local/package-lock.json";
  const components = [{ path, type: "npm", owner: "web" }];
  edit.security = { findings: [{ id: "CVE-2026-1234", affectedFrom: "1.0.0", fixedFrom: "1.1.1", fixedUntil: "2.0.0" }] };
  expect(files[path].packages["node_modules/a"]).toBeUndefined();
  report.advisories[1].security = [{package: "a", id: "CVE-2026-1234", occurrences: [
    { path: "dist/bundle.js", role: "bundled", installed: "1.0.2", candidate: "1.0.2" },
  ]}];
  expect(uncoveredLock(edit, [edit], components, read, report)).toBe(path);
});
