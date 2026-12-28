import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as same, parseArgs } from "node:util";
import { createGitHubClient } from "./github-client";
import { git } from "./update-lifecycle-edits";
import { requireProof, sha } from "./update-lifecycle-plan";
import {
  verificationDigest, verificationRequest, verifyCandidateChecks,
  type VerificationCandidate, type VerificationLive, type VerificationPolicy,
} from "./pr-verification";

export type BugTarget = VerificationCandidate & { issue: number; attempt: string };

function validateTarget(target: BugTarget) {
  requireProof(
    Number.isSafeInteger(target.issue) && target.issue > 0 &&
      Number.isSafeInteger(target.number) && target.number > 0 &&
      typeof target.attempt === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(target.attempt) &&
      typeof target.author === "string" && target.author && typeof target.branch === "string" && target.branch &&
      [target.head, target.tree, target.baseSha].every(value => typeof value === "string" && sha.test(value)) &&
      typeof target.repository === "string" && /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(target.repository),
    "Invalid repair target",
  );
}

export function checkRepairOrigin(cwd: string, repository: string) {
  const origin = git(cwd, "remote", "get-url", "origin");
  requireProof(
    ["https://github.com/" + repository, "git@github.com:" + repository].includes(origin.replace(/\.git$/, "")) &&
      git(cwd, "remote", "get-url", "--push", "origin") === origin,
    "Foreign repair repository",
  );
}

export function trustedBugPolicy(cwd: string, target: BugTarget) {
  validateTarget(target);
  const { repository, baseSha } = target;
  checkRepairOrigin(cwd, repository);
  const file = ".prs/bug-policy.json";
  requireProof(/^100(644|755) blob /.test(git(cwd, "ls-tree", baseSha, "--", file)), "Missing repair policy");
  const policy = JSON.parse(git(cwd, "show", baseSha + ":" + file));
  requireProof(policy.version === 1 && policy.repository === repository && policy.enabled === true,
    "Bug repair policy disabled or foreign");
  return policy;
}

export function trustedVerification(policy: { verification?: Omit<VerificationPolicy, "repository">; repository: string }) {
  const config = policy.verification;
  requireProof(
    config && typeof config.checkApp === "string" && /^[a-z0-9][a-z0-9-]*$/i.test(config.checkApp) &&
      Number.isSafeInteger(config.maxAgeSeconds) && config.maxAgeSeconds > 0 && config.maxAgeSeconds <= 86400 &&
      Array.isArray(config.requiredChecks) && config.requiredChecks.length >= 2,
    "Missing trusted verification configuration",
  );
  return { ...config, repository: policy.repository };
}

export function bugGitHub(cwd: string, repository: string) {
  const client = createGitHubClient({ repoRoot: cwd });
  return (path: string, method = "GET", body?: object) => {
    const endpoint = path === "graphql" ? path : "repos/" + repository + "/" + path;
    const result = client.run([
      "api", "--hostname", "github.com", endpoint, "-X", method, ...(body ? ["--input", "-"] : []),
    ], "Repair request failed. Reconcile any retained intent.", body && JSON.stringify(body));
    return result ? JSON.parse(result) : null;
  };
}

export function liveRepair(target: VerificationCandidate, api: ReturnType<typeof bugGitHub>) {
  const { repository, number, head, baseSha, tree, branch, author } = target;
  const pr = api("pulls/" + number);
  const commit = api("git/commits/" + head);
  const comparison = api("compare/" + baseSha + "..." + head);
  const evidence = api("commits/" + head + "/check-runs?per_page=100");
  const tip = api("git/ref/heads/main").object.sha;
  requireProof(
    pr.number === number && pr.state === "open" && pr.draft === false &&
      pr.base?.ref === "main" && pr.base.repo?.full_name === repository && pr.base.sha === baseSha &&
      pr.head?.repo?.full_name === repository && pr.head.sha === head && pr.head.ref === branch &&
      pr.user?.login === author && commit.sha === head && commit.tree?.sha === tree &&
      comparison.status === "ahead" && comparison.merge_base_commit?.sha === baseSha && tip === baseSha &&
      Array.isArray(evidence.check_runs) && evidence.total_count === evidence.check_runs.length,
    "Stale repair PR, foreign commit or incomplete check evidence",
  );
  const live: VerificationLive = { ...target, tip, closed: false, checks: evidence.check_runs };
  return { live, pr };
}

function external(cwd: string, path: string) {
  const absolute = resolve(cwd, path);
  const rel = relative(realpathSync(cwd), realpathSync(absolute));
  requireProof(realpathSync(absolute) === absolute && (rel === ".." || rel.startsWith(".." + sep)),
    "Use a canonical protected path outside the checkout");
  return absolute;
}

function privateEntry(path: string, directory: boolean) {
  const stat = lstatSync(path);
  requireProof((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    !(stat.mode & 0o077) && stat.uid === process.getuid?.(), "Unprotected repair state");
}

export function readPrivateJson(cwd: string, file: string) {
  const path = external(cwd, file);
  privateEntry(dirname(path), true);
  privateEntry(path, false);
  return JSON.parse(readFileSync(path, "utf8"));
}

export function readGrant(cwd: string, file: string, target: BugTarget, action: "verify" | "merge") {
  const { expiresAt, ...grant } = readPrivateJson(cwd, file);
  requireProof(same(grant, { ...target, action }) && typeof expiresAt === "string" &&
    Date.parse(expiresAt) > Date.now(), "Expired or mismatched repair grant");
}

export function bugJournal(cwd: string, state: string, target: BugTarget, operation: "verify" | "merge", create = false) {
  validateTarget(target);
  let dir = external(cwd, state);
  privateEntry(dir, true);
  for (const segment of ["bug", ...target.repository.split("/"), String(target.issue), operation]) {
    dir = join(dir, segment);
    if (!existsSync(dir) && create) mkdirSync(dir, { mode: 0o700 });
    if (existsSync(dir)) privateEntry(dir, true);
  }
  // Bind the logical attempt in the receipt, so changing its name cannot replay this head.
  const path = (kind: string) => join(dir, target.number + "-" + target.head + "." + kind + ".json");
  return {
    read(kind: string) {
      const file = path(kind);
      if (!existsSync(file)) return undefined;
      privateEntry(file, false);
      return JSON.parse(readFileSync(file, "utf8"));
    },
    record(kind: string, value: object) {
      requireProof(create, "Read-only repair journal");
      const fd = openSync(path(kind), "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(value));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const parent = openSync(dir, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    },
  };
}

export function verifyBug(args: string[], cwd: string) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    file: { type: "string" }, "state-dir": { type: "string" }, grant: { type: "string" },
    dispatch: { type: "boolean" }, json: { type: "boolean" },
  } });
  requireProof(values.file && values["state-dir"] && !!values.dispatch === !!values.grant &&
    tokens.length === Object.keys(values).length,
    "Expected --file CANDIDATE --state-dir PRIVATE_DIR [--dispatch --grant FILE] [--json]");
  const target: BugTarget = JSON.parse(readFileSync(resolve(cwd, values.file), "utf8"));
  const policy = trustedVerification(trustedBugPolicy(cwd, target));
  const request = verificationRequest(target, policy);
  const binding = { target, digest: verificationDigest(policy, target) };
  const api = bugGitHub(cwd, target.repository);
  const { live } = liveRepair(target, api);
  const receipts = bugJournal(cwd, values["state-dir"], target, "verify");
  const intent = receipts.read("intent");
  const acknowledged = receipts.read("requested");
  requireProof((!intent || same(intent.binding, binding)) && (!acknowledged || (intent && same(acknowledged, intent))),
    "Inconsistent verification journal");
  const checks = live.checks.filter(c => policy.requiredChecks.includes(c.name) && c.app?.slug === policy.checkApp);
  if (checks.length) {
    const attempt = verifyCandidateChecks(target, policy, live);
    requireProof(!intent || checks.every(c => Date.parse(c.completed_at) >= intent.since),
      "Checks predate the recorded verification request");
    return { status: "verified", target, attempt };
  }
  if (intent) return { status: acknowledged ? "requested" : "uncertain", target };
  if (!values.dispatch) return { status: "preview", request };
  readGrant(cwd, values.grant!, target, "verify");
  const entry = { binding, since: Math.floor(Date.now() / 1000) * 1000 };
  const writable = bugJournal(cwd, values["state-dir"], target, "verify", true);
  writable.record("intent", entry);
  api("dispatches", "POST", request);
  writable.record("requested", entry);
  return { status: "requested", target };
}
