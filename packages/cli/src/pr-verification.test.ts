import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verificationDigest, verificationRequest, verifyCandidateChecks } from "./pr-verification";
import { verifyBug } from "./bug-verification";

const { gh, git } = vi.hoisted(() => ({ gh: vi.fn(), git: vi.fn() }));
vi.mock("./github-client", () => ({ createGitHubClient: () => ({ run: gh }) }));
vi.mock("./update-lifecycle-edits", () => ({ git }));
const now = "2026-12-26T12:00:00Z";
const repository = "DevwareUK/BOS", baseSha = "a".repeat(40), head = "b".repeat(40), tree = "c".repeat(40);
const candidate = { repository, number: 12, baseSha, head, tree, branch: "bug/gallery", author: "builder" };
const verification = {
  requiredChecks: ["security", "remote-verification"],
  checkApp: "devware-verification",
  verificationWorker: "ghcr.io/devwareuk/bos-verifier@sha256:" + "e".repeat(64),
  verificationPolicy: "b10a6dd0b732dbf62812c859398c02cd2c4c0537ca18f4bdd02fdf8a16399128",
  maxAgeSeconds: 3600,
};
const policy = { repository, ...verification };
const digest = "075bcc61f4da30f4626e5c4910b952c9754cbbc86298b8b05081b1ac611c35d4";
const id = digest + ":12345678-1234-4234-8234-123456789abc";
const request = { event_type: "prs-update-verification", client_payload: {
  version: 1, repository, number: 12, baseSha, head, tree, checks: ["security", "remote-verification"],
} };
function live() {
  return { ...candidate, tip: baseSha, closed: false,
    checks: verification.requiredChecks.map(name => ({
      name, head_sha: head, app: { slug: policy.checkApp }, external_id: id,
      status: "completed", conclusion: "success", completed_at: now,
    })) };
}

let root: string, cwd: string, state: string, args: string[];
const packet = { ...candidate, issue: 3, attempt: "repair-1" };
const permission = { ...packet, action: "verify", expiresAt: "2026-12-26T12:15:00Z" };
let dispatched: number, completed: boolean, foreign: boolean, interrupted: boolean;
beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(now));
  root = realpathSync(mkdtempSync(join(tmpdir(), "prs-verification-")));
  cwd = join(root, "repo");
  state = join(root, "state");
  mkdirSync(cwd);
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(root, "packet"), JSON.stringify(packet));
  writeFileSync(join(root, "grant"), JSON.stringify(permission), { mode: 0o600 });
  args = ["--file", join(root, "packet"), "--state-dir", state, "--json"];
  dispatched = 0;
  completed = foreign = interrupted = false;
  git.mockImplementation((_: string, operation: string) => {
    if (operation === "remote") return "git@github.com:" + repository + ".git";
    if (operation === "ls-tree") return "100644 blob abc";
    if (operation === "show") return JSON.stringify({ repository, version: 1, enabled: true, verification });
    throw Error(operation);
  });
  gh.mockImplementation((argv: string[], _: string, data?: string) => {
    const path = argv[3].replace("repos/" + repository + "/", "");
    const repo = { full_name: repository };
    if (path === "dispatches") {
      expect(argv).toContain("POST");
      expect(data).toBe(JSON.stringify(request));
      dispatched++;
      if (interrupted) throw Error("response lost");
      return "";
    }
    expect(argv).toContain("GET");
    switch (path) {
      case "git/ref/heads/main": return JSON.stringify({ object: { sha: baseSha } });
      case "pulls/12": return JSON.stringify({ number: 12, state: "open", draft: false,
        head: { repo: foreign ? null : repo, sha: head, ref: candidate.branch },
        base: { repo, ref: "main", sha: baseSha }, user: { login: candidate.author } });
      case "git/commits/" + head: return JSON.stringify({ sha: head, tree: { sha: tree } });
      case "compare/" + baseSha + "..." + head:
        return JSON.stringify({ status: "ahead", merge_base_commit: { sha: baseSha } });
      case "commits/" + head + "/check-runs?per_page=100":
        return JSON.stringify({ total_count: completed ? 2 : 0, check_runs: completed ? live().checks : [] });
      default: throw Error(path);
    }
  });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it("preserves the wire protocol and independently pinned digest", () => {
  expect(verificationRequest(candidate, policy)).toEqual(request);
  expect(verificationDigest(policy, candidate)).toBe(digest);
  expect(verificationDigest({ ...policy, verificationPolicy: "f".repeat(64) }, candidate))
    .toBe("bc6be5b336fef002d6d2804510d869d591870f9a123ee3793af6b0cca483ff21");
  expect(verifyCandidateChecks(candidate, policy, live())).toEqual({ id, url: null });
});

it.each(["repository", "baseSha", "tree", "head", "tip", "author", "branch", "number"])("rejects changed %s", key => {
  expect(() => verifyCandidateChecks(candidate, policy, { ...live(), [key]: "foreign" })).toThrow();
});
it.each([
  { external_id: id.slice(0, -1) + "d" }, { app: { slug: "other" } }, { head_sha: baseSha },
  { completed_at: "2026-12-26T09:00:00Z" }, { completed_at: "2026-12-27T00:00:00Z" },
  { details_url: "https://example.org/other" }, { conclusion: "skipped" },
])("rejects stale, incomplete and mixed evidence %j", patch => {
  const value = live();
  Object.assign(value.checks[1], patch);
  expect(() => verifyCandidateChecks(candidate, policy, value)).toThrow();
});

function dispatch() { return verifyBug([...args, "--dispatch", "--grant", join(root, "grant")], cwd); }
it("previews without writing and dispatches once, then verifies the live attempt", () => {
  expect(verifyBug(args, cwd)).toMatchObject({ status: "preview" });
  expect(dispatched).toBe(0);
  expect(dispatch()).toMatchObject({ status: "requested" });
  expect(dispatch()).toMatchObject({ status: "requested" });
  completed = true;
  expect(verifyBug(args, cwd)).toMatchObject({ status: "verified", attempt: { id } });
  expect(dispatched).toBe(1);
});

it("reconciles a lost response by reading the original attempt, never retrying the write", () => {
  interrupted = true;
  expect(dispatch).toThrow();
  expect(dispatch()).toMatchObject({ status: "uncertain" });
  completed = true;
  expect(verifyBug(args, cwd)).toMatchObject({ status: "verified" });
  expect(dispatched).toBe(1);
});

it("rejects foreign heads, missing grants, substituted permissions and symlinks before mutation", () => {
  foreign = true;
  expect(dispatch).toThrow();
  foreign = false;
  expect(() => verifyBug([...args, "--dispatch"], cwd)).toThrow();
  writeFileSync(join(root, "grant"), JSON.stringify({ ...permission, action: "merge" }));
  expect(dispatch).toThrow();
  writeFileSync(join(root, "grant"), JSON.stringify(permission));
  symlinkSync(cwd, join(state,"bug"));
  expect(dispatch).toThrow();
  expect(dispatched).toBe(0);
});
