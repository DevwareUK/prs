import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { generateTree, git } from "./update-lifecycle-edits";
import { hash, validateLock, type Edit, type Plan } from "./update-lifecycle-plan";

const unproven: Edit = {
  issueKey: "npm-cache", owner: "web", releasePath: "site", ecosystem: "npm", path: "package-lock.json",
  package: "lru-cache", lockedVersion: "11.6.6", targetVersion: "11.6.8", compatibilityEvidence: "tested",
  risk: "compatible", exclusions: [], state: "pending",
};
const top = "node_modules/lru-cache";
const nested = "node_modules/@scope/parent/node_modules/lru-cache";
const lock = (version: string) => ({
  packages: { "": {}, [top]: { version: "5.1.1" }, [nested]: { version, dev: true } },
});

const pin = { ...unproven, proof: {
  baseSha256: hash(JSON.stringify(lock(unproven.lockedVersion))),
  candidateSha256: hash(JSON.stringify(lock(unproven.targetVersion))),
  solverVersion: "11.21.3",
}};
it("does not extend legacy receipts to nested edits", () => {
  expect(() => validateLock("npm", lock(pin.lockedVersion), lock(pin.targetVersion), [unproven])).toThrow(/proof/);
});
it("selects the nested package by name and version and preserves the older root copy", () => {
  validateLock("npm", lock(pin.lockedVersion), lock(pin.targetVersion), [pin]);
});
it("matches scoped package names at the end of the installation path", () => {
  const scoped = (version: string) => ({ packages: { "node_modules/a/node_modules/@org/cache": { version } } });
  validateLock("npm", scoped(pin.lockedVersion), scoped(pin.targetVersion), [{ ...pin, package: "@org/cache" }]);
});
it("refuses to guess between multiple copies of the same locked version", () => {
  const before = lock(pin.lockedVersion);
  before.packages[top].version = pin.lockedVersion;
  const after = structuredClone(before);
  after.packages[top].version = pin.targetVersion;
  expect(() => validateLock("npm", before, after, [pin])).toThrow(/ambiguous npm/);
});
it.each(["node_modules/../node_modules/lru-cache", "other/node_modules/lru-cache", "node_modules/vendor/lru-cache"])(
  "rejects noncanonical package paths such as %s", (path) => {
    const invalid = (version: string) => ({ packages: { [path]: { version } } });
    expect(() => validateLock("npm", invalid(pin.lockedVersion), invalid(pin.targetVersion), [pin])).toThrow();
  },
);
it("rejects a changed sibling copy, changed classification, an alias or a relocated pin", () => {
  const before = lock(pin.lockedVersion);
  const after = lock(pin.targetVersion);
  const validate = () => validateLock("npm", before, after, [pin]);
  after.packages[top].version = "5.1.2";
  expect(validate).toThrow(/Unexpected lock changes/);
  after.packages[top].version = "5.1.1";
  after.packages[nested].dev = false;
  expect(validate).toThrow(/classification/);
  after.packages[nested].dev = true;
  Object.assign(before.packages[nested], { name: "other" });
  Object.assign(after.packages[nested], { name: "other" });
  expect(validate).toThrow();
  const moved = { packages: { "": {}, [top]: before.packages[top], "node_modules/b/node_modules/lru-cache": after.packages[nested] } };
  expect(() => validateLock("npm", lock(pin.lockedVersion), moved, [pin])).toThrow();
});
it("re-solves a nested batch in place and checks the resulting install without promoting a transitive pin", () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "prs-nested-")));
  try {
    const repo = join(temp, "repo");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    writeFileSync(join(repo, "package.json"), "{}");
    writeFileSync(join(repo, pin.path), JSON.stringify(lock(pin.lockedVersion)));
    git(repo, "add", ".");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "fixture");
    const baseSha = git(repo, "rev-parse", "HEAD");
    vi.stubEnv("PATH", temp + ":" + process.env.PATH);
    writeFileSync(join(temp, "npm"), "#!" + process.execPath + `
      const fs = require("node:fs"), assert = require("node:assert/strict");
      const args = process.argv.slice(2);
      if (args[0] === "--version") { console.log("11.21.3"); process.exit(0); }
      const lock = JSON.parse(fs.readFileSync("package-lock.json"));
      const flags = ["--ignore-scripts", "--no-fund", "--no-audit"];
      if (args[0] === "update") {
        assert.deepEqual(args, ["update", "--package-lock-only", ...flags, "lru-cache"]);
        lock.packages["${nested}"].version = "${pin.targetVersion}";
        fs.writeFileSync("package-lock.json", JSON.stringify(lock));
      } else {
        assert.deepEqual(args, ["ci", "--dry-run", ...flags]);
        assert.equal(lock.packages["${nested}"].version, "${pin.targetVersion}");
        fs.writeFileSync(process.env.HOME + "/checked", "yes");
      }
    `, { mode: 0o700 });
    const { files } = generateTree(repo, temp, { baseSha, updates: [pin] } as Plan);
    expect(files.map(f => JSON.parse(f.content))).toEqual([lock(pin.targetVersion)]);
    expect(readFileSync(join(temp, "home/checked"), "utf8")).toBe("yes");
  } finally {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});
