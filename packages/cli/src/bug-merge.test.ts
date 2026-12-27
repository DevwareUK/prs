import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mergeBug, reviewBug } from "./bug-merge";
import { verificationDigest } from "./pr-verification";

const { gh, git } = vi.hoisted(() => ({ gh: vi.fn(), git: vi.fn() }));
vi.mock("./github-client", () => ({ createGitHubClient: () => ({ run: gh }) }));
vi.mock("./update-lifecycle-edits", () => ({ git }));
const now = "2026-12-26T12:00:00Z", expiresAt = "2026-12-26T12:10:00Z";
const repository = "org/shop", baseSha = "a".repeat(40), head = "b".repeat(40), tree = "c".repeat(40);
const landed = "e".repeat(40);
const target = { repository, number: 12, issue: 3, attempt: "one", branch: "bug/display", author: "builder",
  baseSha, head, tree, area: "display", severity: "low", evidenceDigest: "d".repeat(64) };
const verification = { requiredChecks: ["security", "remote-verification"], checkApp: "verified",
  verificationWorker: "example/worker@sha256:" + "e".repeat(64), verificationPolicy: "f".repeat(64), maxAgeSeconds: 3600 };
const id = verificationDigest({ repository, ...verification }, target) + ":12345678-1234-4234-8234-123456789abc";
const policy = { version: 1, enabled: true, repository, autoMerge: true, verification,
  reviewers: ["alice", "builder", "release[bot]", "qualified[bot]"], deniedPaths: ["view/payment.ts"],
  areas: { display: { risk: "low", paths: ["view/**"], profile: "ui" } } };
const privilege = { ...target, expiresAt, action: "merge" };
const review = { ...target, expiresAt, action: "review", reviewer: "alice", reviewId: 4,
  behaviourApproved: true, reproductionApproved: true, diffApproved: true };
const checks = verification.requiredChecks.map(name => ({
  name, head_sha: head, app: { slug: verification.checkApp, id: 45 }, external_id: id,
  status: "completed", conclusion: "success", completed_at: now,
}));

let dir: string, cwd: string, args: string[], submit: string[];
let attempted: number, reads: number, fault: string, reviewer: string;
function grant(name: string, value: object) {
  writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });
}

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(now));
  dir = realpathSync(mkdtempSync(join(tmpdir(), "prs-merge-")));
  cwd = join(dir, "repo");
  mkdirSync(cwd);
  grant("candidate", target);
  grant("review", review);
  grant("merge", privilege);
  args = ["--file", join(dir,"candidate"), "--state-dir", dir, "--review", join(dir,"review"), "--json"];
  submit = [...args, "--grant", join(dir,"merge"), "--execute"];
  attempted = reads = 0;
  fault = "";
  reviewer = "alice";
  git.mockImplementation((_: string, op: string, ref: string) => {
    if (op === "remote") return "git@github.com:" + repository + ".git";
    if (op === "ls-tree") return "100644 blob abc";
    if (op === "show" && ref.includes("update-policy")) return JSON.stringify({ reviewers: ["release[bot]"] });
    if (op === "show") return JSON.stringify({ ...policy, autoMerge: fault !== "off" });
    if (op === "diff") return ":100644 100644 " + baseSha + " " + head + " M\0" +
      (fault === "paths" ? "view/payment.ts" : "view/product.ts") + "\0";
    if (op === "rev-parse") return tree;
    throw Error(op);
  });
  gh.mockImplementation((argv: string[], _: string, body?: string) => {
    const path = argv[3].replace("repos/" + repository + "/", "");
    const repo = { full_name: repository };
    if (path === "pulls/12/merge") {
      expect(argv).toContain("PUT");
      expect(JSON.parse(body!)).toEqual({ sha: head, merge_method: "merge" });
      attempted++;
      if (fault === "lost" || fault === "wrong-parent") throw Error("lost");
      return JSON.stringify({ merged: true, sha: landed });
    }
    if (path !== "graphql") expect(argv).toContain("GET");
    switch (path) {
      case "git/ref/heads/main": return JSON.stringify({ object: { sha: attempted ? landed : baseSha } });
      case "pulls/12":
        reads++;
        return JSON.stringify({ number: 12, state: attempted ? "closed" : "open", draft: false,
          merged: !!attempted, merge_commit_sha: attempted ? landed : null, mergeable: true, mergeable_state: "clean",
          head: { repo, sha: fault === "push" && reads > 1 ? tree : head, ref: target.branch },
          base: { repo, ref: "main", sha: baseSha }, user: { login: target.author } });
      case "git/commits/" + head: return JSON.stringify({ sha: head, tree: { sha: tree } });
      case "git/commits/" + landed: return JSON.stringify({ sha: landed, tree: { sha: tree },
        parents: [{ sha: fault === "wrong-parent" ? head : baseSha }, { sha: head }] });
      case "compare/" + baseSha + "..." + head:
        return JSON.stringify({ status: "ahead", merge_base_commit: { sha: baseSha } });
      case "commits/" + head + "/check-runs?per_page=100": return JSON.stringify({
        total_count: 2, check_runs: fault === "attempt" && reads > 1 ?
          checks.map(c => ({ ...c, external_id: id.slice(0,-1) + "1" })) : checks });
      case "branches/main/protection": return JSON.stringify({
        enforce_admins: { enabled: true }, required_conversation_resolution: { enabled: true },
        required_pull_request_reviews: { dismiss_stale_reviews: true, required_approving_review_count: 1 },
        required_status_checks: { strict: fault !== "permissive", checks: checks.map(c => ({context:c.name,app_id:45})) } });
      case "pulls/12/reviews?per_page=100": return JSON.stringify([{ id: 4, user: {
        login: reviewer, type: reviewer.endsWith("[bot]") ? "Bot" : "User" }, state: "APPROVED",
        commit_id: fault === "stale" ? baseSha : head, submitted_at: now },
        ...(fault === "changes" ? [{ id: 5, user: { login: "other" }, state: "CHANGES_REQUESTED" }] : [])]);
      case "graphql": return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: false }, nodes: [{ isResolved: fault !== "thread" }] } } } } });
      default: throw Error(path);
    }
  });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});
it("reviews and previews without merging, then submits only after two fresh reads", () => {
  expect(reviewBug(args, cwd)).toMatchObject({ status: "reviewed" });
  expect(mergeBug(args, cwd)).toMatchObject({ status: "eligible" });
  expect(attempted).toBe(0);
  reads = 0;
  expect(mergeBug(submit, cwd)).toMatchObject({ status: "merged", sha: landed, deployed: false });
  expect(reads).toBeGreaterThanOrEqual(3);
  expect(attempted).toBe(1);
});
it.each(["off", "paths", "stale", "changes", "thread", "permissive", "push", "attempt"])("holds on %s", kind => {
  fault = kind;
  expect(mergeBug(submit, cwd).status).toBe("held");
  expect(attempted).toBe(0);
});
it.each(["builder", "release[bot]", "qualified[bot]"])("rejects self, update bot or unqualified reviewer %s", login => {
  reviewer = login;
  grant("review", { ...review, reviewer, botQualified: login === "release[bot]" });
  expect(mergeBug(submit, cwd).status).toBe("held");
  expect(attempted).toBe(0);
});
it("requires separately qualified bot identity and an exact evidence digest", () => {
  reviewer = "qualified[bot]";
  grant("review", { ...review, reviewer, botQualified: true, evidenceDigest: head });
  expect(mergeBug(args, cwd).status).toBe("held");
  grant("review", { ...review, reviewer, botQualified: true });
  expect(mergeBug(args, cwd).status).toBe("eligible");
  grant("merge", { ...privilege, action: "verify" });
  expect(mergeBug(submit, cwd).status).toBe("held");
  expect(attempted).toBe(0);
});
it.each(["lost","wrong-parent"])("retains an intent on %s and only reconciles the original merge", kind => {
  fault = kind;
  expect(mergeBug(submit, cwd).status).toBe("held");
  expect(mergeBug(submit, cwd).status).toBe(kind === "lost" ? "merged" : "held");
  expect(attempted).toBe(1);
});

it("holds on expired review permission, incomplete evidence and expired merge authority", () => {
  for (const patch of [{expiresAt:now}, {behaviourApproved:false}, {diffApproved:false}, {reproductionApproved:false}]) {
    grant("review", { ...review, ...patch });
    expect(mergeBug(submit, cwd).status).toBe("held");
  }
  grant("review", review);
  grant("merge", { ...privilege, expiresAt: now });
  expect(mergeBug(submit, cwd).status).toBe("held");
  expect(attempted).toBe(0);
});

it("the review phase never accepts merge instructions", () => {
  expect(() => reviewBug(submit, cwd)).toThrow();
  expect(attempted).toBe(0);
});
