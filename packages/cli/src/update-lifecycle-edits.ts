import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  hash,
  inspectIndex,
  npmPinPath,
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
    const label = isAbsolute(name) ? "Package manager" : name;
    throw Error(label + " failed during update. Inspect the private checkout and reconcile any pending write.");
  }
}
export const git = (cwd: string, ...args: string[]) =>
  command(cwd, "git", ["-c", "core.hooksPath=/dev/null", ...args])
    .toString()
    .trim();
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

// Proofs constrain an operator-installed tool. No executable path or command
// comes from the audit, and neither repository can supply PATH entries.
function pinnedSolver(edit: Edit, env: NodeJS.ProcessEnv, roots: string[]) {
  const { ecosystem, proof } = edit;
  requireProof(ecosystem === "composer" || ecosystem === "npm", "Unsupported solver");
  if (!proof) return ecosystem;
  const outside = (path: string) => roots.every((root) => path !== root && !path.startsWith(root + sep));
  const directories = (env.PATH ?? "").split(delimiter).filter((p) => isAbsolute(p) && existsSync(p))
    .map((p) => realpathSync(p)).filter(outside);
  env.PATH = directories.join(delimiter);
  const tool = directories.map((dir) => join(dir, ecosystem)).find((p) => existsSync(p));
  requireProof(tool, "Missing installed solver");
  const executable = realpathSync(tool);
  requireProof(outside(executable) && lstatSync(executable).isFile(), "Untrusted solver path");
  const composer = ecosystem === "composer";
  if (composer || proof.solverSha256 !== undefined) {
    requireProof(proof.solverSha256 === hash(readFileSync(executable)), "Unexpected solver digest");
  }
  const flags = composer ? ["--version", "--no-ansi", "--no-plugins", "--no-scripts"] : ["--version"];
  const output = command(env.HOME!, executable, flags, env).toString().trim();
  const version = composer ? /^Composer version (\S+)(?:\s|$)/.exec(output)?.[1] : output;
  requireProof(version === proof.solverVersion, "Unexpected solver version");
  return executable;
}

function editLock(file: string, edits: Edit[], env: NodeJS.ProcessEnv, roots: string[], plan: Plan) {
  const { policy } = plan;
  const { ecosystem, proof } = edits[0];
  requireProof(edits.every((item) => item.ecosystem === ecosystem && isDeepStrictEqual(item.proof, proof)),
    "Inconsistent lock proofs");
  if (proof) requireProof(hash(readFileSync(file)) === proof.baseSha256, "Unexpected base lock digest");
  const solver = pinnedSolver(edits[0], env, roots);
  const cwd = dirname(file),
    before = read(file);
  if (ecosystem === "npm") {
    const manifest = join(cwd, "package.json");
    const original = readFileSync(manifest);
    const flags = ["--package-lock-only", "--ignore-scripts", "--no-fund", "--no-audit"];
    const nested = edits.map((u) => npmPinPath(before, u)).some((path) => path.includes("/node_modules/"));
    if (nested || (proof && policy?.allowTransitiveLockChanges === true)) {
      // Installing by name promotes indirect dependencies and can conflict with linked peer updates.
      // Resolve in place, then validate the entire diff against the requested pins.
      command(cwd, solver, ["update", ...flags, ...edits.map((edit) => edit.package)], env);
    } else {
      const install = ["install", ...flags];
      command(cwd, solver, [...install, ...edits.map((u) => u.package + "@" + u.targetVersion)], env);
      // Targeting a transitive package temporarily makes it a direct dependency.
      // Restore the reviewed declarations before npm recomputes install flags.
      writeFileSync(manifest, original);
      const lock = read(file);
      if (!isDeepStrictEqual(lock.packages[""], before.packages[""])) {
        lock.packages[""] = before.packages[""];
        writeFileSync(file, JSON.stringify(lock, null, 2) + "\n");
      }
      command(cwd, solver, install, env);
    }
    command(cwd, solver, ["ci", "--dry-run", "--ignore-scripts", "--no-fund", "--no-audit"], env);
  } else {
    command(
      cwd,
      solver,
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
  if (proof) requireProof(hash(readFileSync(file)) === proof.candidateSha256, "Unexpected candidate lock digest");
  const exceptions = { ...policy?.exceptions, ...Object.fromEntries(
    (plan.protectedPackages ?? []).filter(row => row.path === edits[0].path).map(row => [row.name, "manual"]),
  ) };
  validateLock(ecosystem, before, read(file), edits, policy?.allowTransitiveLockChanges === true, exceptions);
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
    } else editLock(file, edits, { ...env }, [realpathSync(cwd), realpathSync(checkout)], plan);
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
