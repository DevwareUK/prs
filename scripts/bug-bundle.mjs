// This verifier is trusted separately from the release. Never load its CLI or manifest as code.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const cli = "bin/prs.cjs";
const skills = ["skills/prs-bug-audit/SKILL.md", "skills/prs-bug-fix/SKILL.md"];
const payload = [cli, ...skills];
const dirs = ["", "bin", "skills", "skills/prs-bug-audit", "skills/prs-bug-fix"];
const files = ["manifest.json", ...payload];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mode = (name) => (name === cli ? "0500" : "0400");
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

function check(ok, message) {
  if (!ok) throw Error(message);
}

function external(path) {
  const full = resolve(path);
  check(realpathSync(full) === full, "Use a canonical path without symlinks");
  for (let dir = full; ; dir = dirname(dir)) {
    check(!stat(join(dir, ".git")), "Release paths must be outside Git checkouts");
    if (dir === dirname(dir)) break;
  }
  return full;
}

function privateRoot(path) {
  const full = external(path);
  const info = stat(full);
  check(
    info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o7777) === 0o700,
    "Use a private operator-owned directory with mode 0700",
  );
  return full;
}

function manifest(commit, bytes) {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      commit,
      files: payload.map((path) => ({
        path,
        mode: mode(path),
        size: bytes[path].length,
        sha256: hash(bytes[path]),
      })),
    }) + "\n",
  );
}

// The manifest cannot choose file paths. Enforce the complete inventory and
// recompute canonical metadata from the same bytes subsequently installed.
function verify(path, commit, pin) {
  const base = external(path);
  const bytes = {};
  for (const dir of dirs) {
    const target = join(base, dir);
    const info = stat(target);
    check(info?.isDirectory() && (info.mode & 0o7777) === 0o500, "Invalid release directory");
    const names = readdirSync(target).map((name) => join(dir, name));
    check(
      names.every((name) => dirs.includes(name) || files.includes(name)),
      "Unexpected release entry",
    );
  }
  for (const name of files) {
    const target = join(base, name);
    const info = stat(target);
    check(
      info?.isFile() &&
        info.nlink === 1 &&
        (info.mode & 0o7777) === Number.parseInt(mode(name), 8) &&
        info.size > 0 &&
        info.size <= 32 * 1024 * 1024,
      "Invalid release file or permissions",
    );
    bytes[name] = readFileSync(target);
  }
  const expected = manifest(commit, bytes);
  check(
    bytes["manifest.json"].equals(expected) && pin === "sha256:" + hash(expected),
    "Mismatched release, commit or independent digest",
  );
  return bytes;
}

function publish(dest, bytes, commit, pin) {
  const parent = privateRoot(dirname(dest));
  check(!stat(dest), "Release path already exists");
  const stage = mkdtempSync(join(parent, ".stage-"));
  try {
    for (const dir of dirs.slice(1)) mkdirSync(join(stage, dir), { mode: 0o700 });
    for (const name of files) {
      const file = join(stage, name);
      writeFileSync(file, bytes[name], { flag: "wx", mode: 0o600 });
      chmodSync(file, Number.parseInt(mode(name), 8));
    }
    for (const dir of [...dirs].reverse()) chmodSync(join(stage, dir), 0o500);
    verify(stage, commit, pin);
    check(!stat(dest), "Release path already exists");
    // Darwin requires write permission on the directory being renamed. Verification
    // rejects a directory left writable if the process stops before the final chmod.
    if (process.platform === "darwin") chmodSync(stage, 0o700);
    renameSync(stage, dest);
    if (process.platform === "darwin") chmodSync(dest, 0o500);
  } catch (error) {
    for (const dir of dirs) if (stat(join(stage, dir))) chmodSync(join(stage, dir), 0o700);
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  verify(dest, commit, pin);
}

async function build(commit, output) {
  const repo = dirname(dirname(fileURLToPath(import.meta.url)));
  const git = (...args) =>
    execFileSync("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      maxBuffer: 64 * 1024 * 1024,
    });
  const reviewed = () =>
    check(
      git("rev-parse", "HEAD").toString().trim() === commit &&
        !git("status", "--porcelain", "--untracked-files=all").length,
      "Expected the exact clean reviewed commit",
    );
  reviewed();
  check(!stat(output), "Release path already exists");
  const work = mkdtempSync(join(privateRoot(dirname(output)), ".build-"));
  try {
    // Export tracked source only. Never rely on ignored dist files or a checkout's dependency tree.
    const sources = [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "tsconfig.json",
      "tsconfig.base.json",
      "packages",
      ...skills,
    ];
    check(
      git("ls-tree", "-r", commit, "--", ...sources)
        .toString()
        .trim()
        .split("\n")
        .every((line) => /^100(644|755) blob /.test(line)),
      "Unsupported source entry",
    );
    execFileSync("tar", ["-xf", "-"], {
      cwd: work,
      input: git("archive", "--format=tar", commit, "--", ...sources),
    });
    const run = (...args) => execFileSync("pnpm", args, { cwd: work, encoding: "utf8" }).trim();
    const pkg = JSON.parse(readFileSync(join(work, "package.json"), "utf8"));
    check("pnpm@" + run("--version") === pkg.packageManager, "Unexpected pnpm version");
    run("install", "--offline", "--frozen-lockfile", "--ignore-scripts");
    const esbuild = createRequire(join(work, "package.json"))("esbuild");
    check(esbuild.version === pkg.devDependencies.esbuild, "Unexpected bundler version");
    // The restricted entry rejects both operations before dispatch. Also omit
    // the optional application review and merge implementation from the artefact.
    const result = await esbuild.build({
      plugins: [
        {
          name: "pr-only",
          setup(builder) {
            builder.onLoad({ filter: /\/packages\/cli\/src\/bug-merge\.ts$/ }, () => ({
              contents:
                'export function mergeBug() { throw Error("Command not available in the PR-only toolkit"); } export const reviewBug = mergeBug;',
            }));
          },
        },
      ],
      absWorkingDir: work,
      entryPoints: ["packages/cli/src/bug-bundle-entry.ts"],
      alias: {
        "@prs/contracts": "./packages/contracts/src/index.ts",
        "@prs/core": "./packages/core/src/index.ts",
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: "node",
      target: "node20",
      format: "cjs",
      legalComments: "inline",
      logLevel: "silent",
    });
    check(
      Object.keys(result.metafile.inputs).every((name) => !isAbsolute(name) && !name.startsWith("../")) &&
        Object.values(result.metafile.outputs).every((out) =>
          out.imports.every((item) => isBuiltin(item.path)),
        ),
      "Standalone build unexpectedly depends on external code",
    );
    const bytes = { [cli]: Buffer.from(result.outputFiles[0].contents) };
    for (const name of skills) bytes[name] = readFileSync(join(work, name));
    bytes["manifest.json"] = manifest(commit, bytes);
    const pin = "sha256:" + hash(bytes["manifest.json"]);
    reviewed();
    publish(output, bytes, commit, pin);
    return pin;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main([action, ...args]) {
  const flags = {
    build: ["commit", "output"],
    verify: ["bundle", "commit", "pin"],
    install: ["bundle", "commit", "pin", "root"],
  };
  check(Object.hasOwn(flags, action), "Expected build, verify or install");
  const options = Object.fromEntries(flags[action].map((name) => [name, { type: "string" }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  check(
    tokens.length === flags[action].length &&
      flags[action].every((name) => values[name]) &&
      /^[0-9a-f]{40}$/.test(values.commit),
    "Expected unique flags and a full reviewed commit",
  );
  const { commit } = values;
  let path, pin;
  if (action === "build") {
    path = resolve(values.output);
    pin = await build(commit, path);
  } else {
    pin = values.pin;
    check(/^sha256:[0-9a-f]{64}$/.test(pin), "Expected independent sha256 pin");
    path = resolve(values.bundle);
    const bytes = verify(path, commit, pin);
    if (action === "install") {
      path = join(privateRoot(values.root), pin.slice(7));
      publish(path, bytes, commit, pin);
    }
  }
  console.log(JSON.stringify({ version: 1, commit, pin, path }));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
