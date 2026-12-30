import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateTree, git } from "./update-lifecycle-edits";
import { hash, type Edit, type Plan } from "./update-lifecycle-plan";

let temp: string, repo: string;
beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "prs-solver-")));
  repo = join(temp, "source");
  mkdirSync(repo);
  git(repo, "init", "--quiet");
  vi.stubEnv("PATH", temp + ":" + process.env.PATH);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

function fixture(ecosystem: "npm" | "composer", nested = false, optIn = false) {
  const composer = ecosystem === "composer";
  const path = composer ? "composer.lock" : "package-lock.json";
  const name = composer ? "vendor/cache" : "cache";
  const solverVersion = composer ? "2.11.4" : "11.21.3";
  const lock = (version: string) => JSON.stringify(composer
    ? { packages: [{ name, version }] }
    : { packages: { "": {}, [nested ? "node_modules/parent/node_modules/cache" : "node_modules/cache"]: { version } } });
  const before = lock("1.0.0"), after = lock("1.0.1");
  const solver = "#!" + process.execPath + `
    const fs = require("node:fs"), args = process.argv.slice(2);
    if (args[0] === "--version") {
      console.log("${composer ? "Composer version 2.11.4 2026-12-09 16:36:26" : solverVersion}");
      fs.writeFileSync(process.env.HOME + "/version", args.join(" "));
    } else {
      if (${optIn} && args[0] !== "ci" && (args[0] !== "update" || args.at(-1) !== "cache")) throw Error("wrong recipe");
      if (${nested} && args[0] === "update" && args.filter(x => !x.startsWith("--")).join(" ") !== "update cache") {
        throw Error("Broad npm update would include unrelated packages");
      }
      fs.writeFileSync(process.env.HOME + "/solver", "yes");
      fs.writeFileSync("${path}", ${JSON.stringify(after)});
    }
  `;
  writeFileSync(join(temp, ecosystem), solver, { mode: 0o700 });
  writeFileSync(join(repo, path), before);
  writeFileSync(join(repo, composer ? "composer.json" : "package.json"), "{}");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "fixture");
  const baseSha = git(repo, "rev-parse", "HEAD");
  const proof = { baseSha256: hash(before), candidateSha256: hash(after), solverVersion,
    solverSha256: composer ? hash(solver) : undefined };
  const pin: Edit = { issueKey: "cache", owner: "web", releasePath: "site", ecosystem, path,
    package: name, lockedVersion: "1.0.0", targetVersion: "1.0.1", compatibilityEvidence: "tested",
    risk: "compatible", exclusions: [], state: "pending", proof };
  const updates = [pin];
  const run = () => generateTree(repo, temp, { baseSha, updates, policy: {allowTransitiveLockChanges:optIn} } as Plan);
  return { proof, run, updates, after, solver };
}

it.each(["npm", "composer"] as const)("checks the exact %s solver and both lock digests", (name) => {
  const { run, after } = fixture(name);
  expect(run().files[0].content).toBe(after);
  expect(existsSync(join(temp, "home/version"))).toBe(true);
});
it.each(["npm", "composer"] as const)("refuses a different %s version before resolving", (name) => {
  const { run, proof } = fixture(name);
  proof.solverVersion += "0";
  expect(run).toThrow(/solver version/);
  expect(existsSync(join(temp, "home/solver"))).toBe(false);
});
it.each(["baseSha256", "candidateSha256"] as const)("requires the exact %s bytes", (key) => {
  const { run, proof } = fixture("npm");
  proof[key] = hash("other");
  expect(run).toThrow(/lock digest/);
  expect(existsSync(join(temp, "home/solver"))).toBe(key === "candidateSha256");
});
it.each([undefined, hash("wrong file")])("requires the Composer binary digest before execution", (value) => {
  const { run, proof } = fixture("composer");
  proof.solverSha256 = value;
  expect(run).toThrow(/solver digest/);
  expect(existsSync(join(temp, "home/version"))).toBe(false);
});
it("rejects mixed proof and legacy edits for one lock", () => {
  const { run, updates } = fixture("composer");
  updates.unshift({ ...updates[0], proof: undefined });
  expect(run).toThrow(/Inconsistent/);
  expect(existsSync(join(temp, "home/version"))).toBe(false);
});
it("rejects a PATH entry symlinking to the source repository even with the expected digest", () => {
  const { run, solver } = fixture("composer");
  writeFileSync(join(repo, "from-repo"), solver, { mode: 0o700 });
  rmSync(join(temp, "composer"));
  symlinkSync(join(repo, "from-repo"), join(temp, "composer"));
  expect(run).toThrow(/solver path/);
  expect(existsSync(join(temp, "home/version"))).toBe(false);
});

it("resolves only the named nested package instead of updating unrelated pins", () => {
  const { run, after } = fixture("npm", true);
  expect(run().files[0].content).toBe(after);
});

it("uses selected-name npm update for opted-in proof-backed pins without rewriting declarations", () => {
  const {run} = fixture("npm", false, true);
  expect(run().files).toHaveLength(1);
});
