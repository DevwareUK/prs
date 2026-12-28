import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

const root = mkdtempSync(join(realpathSync(tmpdir()), "prs-bundle-"));
const repo = join(root, "source"),
  release = join(root, "release"),
  other = join(root, "consumer");
const tool = join(repo, "scripts/bug-bundle.mjs");
const cli = "bin/prs.cjs";
const skills = ["prs-bug-audit", "prs-bug-fix"].map((name) => "skills/" + name + "/SKILL.md");
let commit: string, pin: string;

function run(cwd: string, command: string, ...args: string[]) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "", PRS_DISABLE_AUTO_RUN: "" },
  }).trim();
}
function invoke(...args: string[]) {
  return JSON.parse(run(other, process.execPath, tool, ...args));
}
function verify(path: string, expectedPin = pin, expectedCommit = commit) {
  return invoke("verify", "--bundle", path, "--pin", expectedPin, "--commit", expectedCommit);
}
function install(path: string, dir: string) {
  return invoke("install", "--bundle", path, "--pin", pin, "--commit", commit, "--root", dir);
}
function writable(dir: string) {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) writable(join(dir, entry.name));
  }
}
afterAll(() => {
  writable(root);
  rmSync(root, { recursive: true, force: true });
});

beforeAll(() => {
  mkdirSync(other);
  mkdirSync(repo);
  for (const name of [
    "packages",
    "skills",
    "scripts",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.base.json",
    ".npmrc",
  ]) {
    cpSync(resolve(name), join(repo, name), {
      recursive: true,
      filter: (file) => !["node_modules", "dist"].includes(basename(file)),
    });
  }
  const git = (...args: string[]) => run(repo, "git", "-c", "core.hooksPath=/dev/null", ...args);
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.org",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Reviewed source",
  );
  commit = git("rev-parse", "HEAD");
  const built = invoke("build", "--commit", commit, "--output", release);
  pin = built.pin;
  expect(built).toEqual({ version: 1, commit, pin, path: release });
}, 60000);

test("reproducible output and standalone bug CLI in an unrelated checkout", () => {
  const next = join(root, "next");
  expect(invoke("build", "--commit", commit, "--output", next).pin).toBe(pin);
  expect(pin).toBe(
    "sha256:" +
      createHash("sha256")
        .update(readFileSync(join(release, "manifest.json")))
        .digest("hex"),
  );
  expect(verify(next)).toEqual({ version: 1, commit, path: next, pin });
  for (const path of [...skills, cli, "manifest.json"]) {
    expect(readFileSync(join(next, path)).equals(readFileSync(join(release, path)))).toBe(true);
  }
  for (const path of skills)
    expect(readFileSync(join(next, path)).equals(readFileSync(join(repo, path)))).toBe(true);
  run(other, "git", "init", "-q");
  run(other, "git", "remote", "add", "origin", "https://github.com/example/shop.git");
  writeFileSync(
    join(other, "observation.json"),
    JSON.stringify({
      version: 1,
      source: "github",
      issue: 2,
      repository: "example/shop",
      baseSha: "a".repeat(40),
      observedAt: "2026-01-01T00:00:00Z",
      fingerprint: "empty",
      area: "images",
      severity: "low",
      evidence: ["fixture:empty"],
    }),
  );
  expect(readFileSync(join(next, cli), "utf8")).not.toContain("Insufficient branch protection");
  const call = (...args: string[]) => run(other, process.execPath, join(release, cli), ...args);
  expect(JSON.parse(call("bug", "validate", "--file", "observation.json", "--json")).status).toBe("valid");
  expect(call("--help")).toContain("outcome");
  expect(call("--help")).toContain("batch|batch-verify");
  expect(() => call("bug", "batch", "--json")).toThrow(/--grant/);
  expect(() => call("bug", "batch-verify", "--dispatch", "--json")).toThrow(/Unknown option/);
  expect(() => call("bug", "batch-verify", "--file", "observation.json", "--state-dir", root, "--json"))
    .toThrow(/Private external repair state/);
  for (const args of [
    ["bug", "merge"],
    ["bug", "review"],
    ["setup"],
    ["skills", "install"],
    ["tool", "issue", "ready", "2"],
    ["tool", "issue", "context", "2", "--issue-set", "file"],
  ]) {
    expect(() => call(...args)).toThrow(/not available/i);
  }
}, 60000);

test("dirty and mismatched sources cannot issue a release", () => {
  const output = join(root, "dirty");
  expect(() => invoke("build", "--commit", "0".repeat(40), "--output", output)).toThrow();
  writeFileSync(join(repo, "unreviewed.txt"), "changed");
  try {
    expect(() => invoke("build", "--commit", commit, "--output", output)).toThrow();
    expect(existsSync(output)).toBe(false);
  } finally {
    unlinkSync(join(repo, "unreviewed.txt"));
  }
});

test("requires a separate exact commit and pin, and rejects changed, partial or linked trees", () => {
  expect(() => verify(release, "sha256:" + "0".repeat(64))).toThrow();
  expect(() => verify(release, pin, "f".repeat(40))).toThrow();
  expect(() => invoke("verify", "--bundle", release, "--commit", commit)).toThrow();
  const bad = join(root, "invalid");
  cpSync(release, bad, { recursive: true });
  chmodSync(bad, 0o700);
  writeFileSync(join(bad, "extra"), "bad");
  chmodSync(bad, 0o500);
  expect(() => verify(bad)).toThrow();
  chmodSync(bad, 0o700);
  unlinkSync(join(bad, "extra"));
  chmodSync(bad, 0o500);
  const file = join(bad, cli),
    bin = join(bad, "bin");
  expect(verify(bad).pin).toBe(pin);
  chmodSync(file, 0o700);
  expect(() => verify(bad)).toThrow();
  chmodSync(file, 0o500);
  chmodSync(bin, 0o700);
  unlinkSync(file);
  chmodSync(bin, 0o500);
  expect(() => verify(bad)).toThrow();
  for (const replace of [
    () => symlinkSync(join(release, cli), file),
    () => linkSync(join(release, cli), file),
    () => writeFileSync(file, "changed", { mode: 0o500 }),
  ]) {
    chmodSync(bin, 0o700);
    replace();
    chmodSync(bin, 0o500);
    expect(() => verify(bad)).toThrow();
    chmodSync(bin, 0o700);
    unlinkSync(file);
  }
  expect(() => install(bad, root)).toThrow();
  expect(existsSync(join(root, pin.slice(7)))).toBe(false);
});

test("installs a fresh read-only tree once outside repositories and refuses unsafe roots", () => {
  const dir = join(root, "private"),
    alias = join(root, "alias"),
    checkout = join(repo, "unsafe");
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(checkout, { mode: 0o700 });
  symlinkSync(dir, alias);
  expect(() => install(release, alias)).toThrow();
  expect(() => install(release, checkout)).toThrow();
  chmodSync(dir, 0o755);
  expect(() => install(release, dir)).toThrow();
  chmodSync(dir, 0o700);
  const dest = join(dir, pin.slice(7));
  expect(install(release, dir)).toEqual({ version: 1, path: dest, commit, pin });
  expect(verify(dest).pin).toBe(pin);
  expect(statSync(join(dest, cli)).mode & 0o777).toBe(0o500);
  expect(statSync(join(dest, skills[0])).mode & 0o777).toBe(0o400);
  expect(() => install(release, dir)).toThrow();
  expect(readdirSync(dir)).toEqual([pin.slice(7)]);
  expect(run(other, process.execPath, join(dest, cli), "--help")).toContain("audit");
});
