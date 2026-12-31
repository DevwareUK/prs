import { expect, it } from "vitest";
import { validateLock, type Edit } from "./update-lifecycle-plan";

const proof = { baseSha256: "a".repeat(64), candidateSha256: "b".repeat(64), solverVersion: "11.21.3" };
const npm = (name: string, version = "1.0.0") => ({
  version, dev: true, integrity: "sha512-" + Buffer.alloc(64, 1).toString("base64"),
  resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`,
});
const composer = (name: string, version = "1.0.0") => ({
  name, version, type: "library",
  source: { type: "git", url: `https://github.com/${name}.git`, reference: proof.baseSha256.slice(0, 40) },
  dist: { type: "zip", url: `https://api.github.com/repos/${name}/zipball/${proof.baseSha256.slice(0, 40)}`,
    reference: proof.baseSha256.slice(0, 40) },
});
function fixture(isComposer = false, remove = false) {
  const ecosystem = isComposer ? "composer" : "npm";
  const name = isComposer ? "vendor/parent" : "get-intrinsic";
  const child = isComposer ? "vendor/child" : "async-generator-function";
  const edit = { package: name, lockedVersion: "1.3.0", targetVersion: "1.3.2", proof } as Edit;
  function lock(version: string, include: boolean): any {
    if (isComposer) return { packages: [], "packages-dev": [
      { ...composer(name, version), require: include ? { [child]: "^1.0" } : {} },
      ...(include ? [composer(child)] : []),
    ] };
    return { packages: { "": {}, ["node_modules/" + name]: {
      ...npm(name, version), dependencies: include ? { [child]: "^1.0.0" } : {},
    }, ...(include ? { ["node_modules/" + child]: npm(child) } : {}) } };
  }
  const before = lock(edit.lockedVersion, remove);
  const after = lock(edit.targetVersion, !remove);
  const check = (opt = true, exceptions = {}) => validateLock(ecosystem, before, after, [edit], opt, exceptions);
  return { check, before, after, child, edit, parent: after.packages["node_modules/" + name],
    entry: isComposer ? after["packages-dev"][1] : after.packages["node_modules/" + child] };
}

it.each([false, true])("requires policy opt-in, proof and no package exception (Composer %s)", (composer) => {
  for (const remove of [false, true]) {
    const { check, child, edit } = fixture(composer, remove);
    expect(() => check(false)).toThrow();
    check();
    expect(() => check(true, { [child]: "manual" })).toThrow();
    delete edit.proof;
    expect(() => check()).toThrow();
  }
});
it.each([
  { integrity: undefined }, { integrity: "sha512-invalid" }, { dev: false }, { link: true },
  { name: "other" }, { hasInstallScript: true }, { resolved: "https://evil.invalid/x" },
  { resolved: npm("other").resolved }, { scripts: { install: "sh" } }, { version: "dev-main" },
])("refuses unsafe npm additions %j", (change) => {
  const { entry, check } = fixture();
  Object.assign(entry, change);
  expect(() => check()).toThrow();
});
it("accepts a nested dependency chain and rejects unrelated, aliased or moved packages", () => {
  const { entry, parent, check, after, child, before } = fixture();
  const nested = `node_modules/${child}/node_modules/@scope/dep`;
  after.packages[nested] = npm("@scope/dep");
  expect(() => check()).toThrow();
  entry.dependencies = { "@scope/dep": "^1.0.0" };
  check();
  parent.dependencies[child] = "npm:other@1";
  expect(() => check()).toThrow();
  parent.dependencies[child] = "^1.0.0";
  before.packages["node_modules/@scope/dep"] = npm("@scope/dep");
  expect(() => check()).toThrow();
});
it("rejects removals still needed by a sibling or root", () => {
  const { check, before, after, child } = fixture(false, true);
  for (const lock of [before, after]) lock.packages[""].devDependencies = { [child]: "^1" };
  expect(() => check()).toThrow();
});
it.each([
  { source: undefined }, { dist: undefined }, { type: "composer-plugin" }, { scripts: { install: "sh" } },
  { source: { ...composer("vendor/child").source, url: "https://evil.invalid/x" } },
  { dist: { ...composer("vendor/child").dist, reference: "b".repeat(40) } },
])("rejects unsafe Composer additions %j", (change) => {
  const { entry, check } = fixture(true);
  Object.assign(entry, change);
  expect(() => check()).toThrow();
});
it("rejects Composer scope changes and unrelated metadata", () => {
  const { after, check } = fixture(true);
  after.packages.push(after["packages-dev"].pop());
  expect(() => check()).toThrow();
  after["packages-dev"].push(after.packages.pop());
  after["content-hash"] = "changed";
  expect(() => check()).toThrow();
});
it("rejects source substitution, lost integrity and new unsafe requirements on the requesting pin", () => {
  for (const change of [
    { resolved: npm("unrelated", "1.3.2").resolved }, { integrity: undefined },
    { scripts: { postinstall: "sh" } }, { optionalDependencies: { extra: "file:../unreviewed" } },
  ]) {
    const { parent, check } = fixture();
    Object.assign(parent, change);
    expect(() => check()).toThrow();
  }
  const { after, check } = fixture(true);
  after["packages-dev"][0].source.url = "https://github.com/other/package.git";
  expect(() => check()).toThrow();
});
it("refuses a removal still required by the requested update", () => {
  const { parent, check, child } = fixture(false, true);
  parent.dependencies[child] = "^1.0.0";
  expect(() => check()).toThrow();
});
it("rejects development-only dependencies promoted by a new runtime package", () => {
  const { parent, entry, check, before, after } = fixture();
  for (const lock of [before, after]) {
    lock.packages["node_modules/dev-only"] = npm("dev-only");
    delete lock.packages["node_modules/get-intrinsic"].dev;
  }
  delete entry.dev;
  parent.dependencies = { "async-generator-function": "^1.0.0" };
  entry.dependencies = { "dev-only": "^1.0.0" };
  expect(() => check()).toThrow();
});
it("rejects a workspace relocation even when the dependency name is unchanged", () => {
  const { check, after, child, entry } = fixture();
  delete after.packages["node_modules/" + child];
  after.packages["packages/workspace/node_modules/" + child] = entry;
  expect(() => check()).toThrow();
});

it("checks security pin integrity and source even without any transitive delta", () => {
  const { before, after, child, edit, parent, check } = fixture();
  edit.risk = "security";
  parent.integrity = "sha512-" + Buffer.alloc(64, 2).toString("base64");
  delete after.packages["node_modules/" + child];
  parent.dependencies = {};
  check(false);
  for (const change of [{ integrity: undefined }, { integrity: before.packages["node_modules/" + edit.package].integrity },
    { resolved: npm("unrelated").resolved }, { scripts: { install: "unsafe" } }]) {
    const original = structuredClone(parent);
    Object.assign(parent, change);
    expect(() => check(false)).toThrow();
    Object.assign(parent, original);
  }
});

it("requires an immutable new Composer reference for a security patch and keeps its original section", () => {
  const { before, after, edit, check } = fixture(true);
  edit.risk = "security";
  const row = after["packages-dev"][0];
  after["packages-dev"] = [row];
  row.require = {};
  expect(() => check(false)).toThrow();
  row.source.reference = row.dist.reference = "e".repeat(40);
  row.dist.url = row.dist.url.replace(before["packages-dev"][0].dist.reference, row.dist.reference);
  check(false);
  after.packages.push(after["packages-dev"].pop());
  expect(() => check(false)).toThrow();
});
