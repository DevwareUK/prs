import {
  unlinkSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { hash } from "./update-lifecycle-plan";

function external(cwd: string, name: string, dir: boolean) {
  const path = resolve(name),
    root = realpathSync(cwd);
  const stat = lstatSync(path);
  if (
    path === root ||
    path.startsWith(root + sep) ||
    path !== realpathSync(path) ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
  )
    throw Error("Private external repair state required");
  return path;
}
export function readPrivate(cwd: string, file: string) {
  external(cwd, dirname(file), true);
  return JSON.parse(readFileSync(external(cwd, file, false), "utf8"));
}
export function writeIntent(cwd: string, state: string, name: string, value: object) {
  const dir = external(cwd, state, true);
  if (!/^[a-z0-9.-]+$/.test(name)) throw Error("Invalid intent");
  const fd = openSync(join(dir, name), "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const parent = openSync(dir, "r");
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

type Claim = {
  repository: string;
  day: string;
  issue: number;
  fingerprint: string;
  binding: string;
  dailyLimit: number;
};
export function claimBug(cwd: string, state: string, input: Claim) {
  const dir = external(cwd, state, true);
  const prefix = "repair." + hash(input.repository) + ".";
  const lock = prefix + "lock";
  // An interrupted claim leaves a visible lock. Only an operator may reconcile it.
  try {
    writeIntent(cwd, state, lock, input);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return { status: "held", reason: "busy" };
    throw e;
  }
  let spent = 0;
  try {
    const files = readdirSync(dir);
    for (const name of files.filter((n) => n.startsWith(prefix) && n.endsWith(".claim"))) {
      const old = readPrivate(cwd, join(dir, name));
      if (!old?.attempt || old.repository !== input.repository || !old.day) throw Error("Invalid receipt");
      if (old.day === input.day) spent++;
      if (
        (old.issue === input.issue || old.fingerprint === input.fingerprint) &&
        (!files.includes(name + ".resolved") || readPrivate(cwd,join(dir,name+".resolved")).attempt!==old.attempt)
      )
        return { status: "held", reason: "reconcile", attempt: old.attempt };
    }
    if (spent >= input.dailyLimit) return { status: "held", reason: "quota" };
    const attempt = randomUUID(),
      file = prefix + attempt + ".claim";
    writeIntent(cwd, dir, file, { ...input, attempt });
    return { status: "claimed", issue: input.issue, attempt, file, binding: input.binding };
  } finally {
    unlinkSync(join(dir, lock));
  }
}
