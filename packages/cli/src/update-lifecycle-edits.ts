import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  inspectIndex,
  replacePin,
  requireProof,
  validateLock,
  type Edit,
  type Plan,
} from "./update-lifecycle-plan";

export function command(cwd: string, name: string, args: string[], env = process.env, input?: string) {
  try {
    return execFileSync(name, args, {
      cwd,
      env,
      input,
      timeout: 120000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    // Never forward package manager, registry or transport diagnostics into a public log.
    throw Error(name + " failed during update. Inspect the private checkout and reconcile any pending write.");
  }
}
export const git = (cwd: string, ...args: string[]) =>
  command(cwd, "git", ["-c", "core.hooksPath=/dev/null", ...args])
    .toString()
    .trim();
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function editLock(file: string, edits: Edit[], env: NodeJS.ProcessEnv) {
  const { ecosystem } = edits[0];
  const cwd = dirname(file),
    before = read(file);
  if (ecosystem === "npm") {
    const manifest = join(cwd, "package.json");
    const original = readFileSync(manifest);
    command(
      cwd,
      "npm",
      [
        "install",
        "--package-lock-only",
        "--ignore-scripts",
        "--no-fund",
        "--no-audit",
        ...edits.map((u) => u.package + "@" + u.targetVersion),
      ],
      env,
    );
    // npm install may rewrite the declared dependency ranges. Retain the
    // reviewed ranges and ask npm ci to verify that the lock still satisfies them.
    writeFileSync(manifest, original);
    const lock = read(file);
    if (!isDeepStrictEqual(lock.packages[""], before.packages[""])) {
      lock.packages[""] = before.packages[""];
      writeFileSync(file, JSON.stringify(lock, null, 2) + "\n");
    }
    command(cwd, "npm", ["ci", "--dry-run", "--ignore-scripts", "--no-fund", "--no-audit"], env);
  } else {
    command(
      cwd,
      "composer",
      [
        "update",
        "--no-install",
        "--no-scripts",
        "--no-plugins",
        "--no-interaction",
        ...edits.map((u) => u.package + ":" + u.targetVersion),
      ],
      env,
    );
  }
  validateLock(ecosystem, before, read(file), edits);
}

export function generateTree(cwd: string, temp: string, plan: Plan) {
  const checkout = join(temp, "checkout"),
    home = join(temp, "home");
  mkdirSync(home, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, CI: "true", GIT_TERMINAL_PROMPT: "0" };
  git(cwd, "clone", "--local", "--no-hardlinks", "--no-checkout", "--", cwd, checkout);
  git(checkout, "checkout", "--detach", plan.baseSha);
  const paths = [...new Set(plan.updates.map((u) => u.path))].sort();
  const expected = new Map<string, Buffer>();
  for (const path of paths) {
    const file = join(checkout, path);
    const edits = plan.updates.filter((u) => u.path === path);
    requireProof(realpathSync(file) === file && lstatSync(file).isFile(), "Update target is not a regular file");
    if (edits[0].ecosystem === "docker") {
      let text = readFileSync(file, "utf8");
      for (const edit of edits) {
        const raw = command(
          checkout,
          "docker",
          ["buildx", "imagetools", "inspect", "--raw", edit.package + ":" + edit.targetVersion],
          env,
        );
        inspectIndex(raw, edit.digest!);
        text = replacePin(text, edit);
      }
      writeFileSync(file, text);
    } else editLock(file, edits, env);
    expected.set(path, readFileSync(file));
  }
  const changed = git(checkout, "diff", "--name-only", "HEAD").split("\n").sort();
  requireProof(
    isDeepStrictEqual(changed, paths) &&
      !git(checkout, "ls-files", "--others", "--exclude-standard") &&
      !git(checkout, "diff", "--summary", "HEAD") &&
      !git(checkout, "diff", "--cached", "--name-only"),
    "Unexpected package-manager changes",
  );
  git(checkout, "add", "--", ...paths);
  const tree = git(checkout, "write-tree");
  requireProof(
    isDeepStrictEqual(git(checkout, "diff", "--name-only", plan.baseSha, tree).split("\n").sort(), paths),
    "Unexpected proposed tree",
  );
  const files = paths.map((path) => {
    const bytes = expected.get(path)!;
    requireProof(
      command(checkout, "git", ["show", tree + ":" + path]).equals(bytes) &&
        Buffer.from(bytes.toString()).equals(bytes) &&
        git(checkout, "ls-tree", tree, "--", path).startsWith("100644 blob "),
      "Unexpected proposed file content or mode",
    );
    return { path, type: "blob", mode: "100644", content: bytes.toString() };
  });
  return { tree, files };
}
