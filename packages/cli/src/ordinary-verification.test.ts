import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { requestVerification, type VerificationEvent } from "../scripts/verify-pr/index.mjs";

const repo = "example/shop",
  base = "a".repeat(40),
  head = "b".repeat(40),
  tree = "c".repeat(40);
const cfg = {
  repository: repo,
  auditBranch: "maintenance/daily",
  app: "shop-verifier",
  appId: 77,
  worker: "registry/worker@sha256:" + "1".repeat(64),
  policy: "2".repeat(64),
};
const ctx = {
  repository: repo,
  event: "pull_request_target",
  ref: "refs/heads/main",
  sha: base,
  workflow: repo + "/.github/workflows/ordinary.yml@refs/heads/main",
  runId: 32,
  attempt: 1,
};
const now = Date.parse("2026-10-08T10:00:00Z");
const iso = new Date(now - 60000).toISOString();
const request = {
  version: 1,
  repository: repo,
  number: 7,
  baseSha: base,
  head,
  tree,
  checks: ["remote-verification", "security"],
};
const digest = createHash("sha256")
  .update(
    JSON.stringify({
      baseSha: base,
      head,
      tree,
      worker: cfg.worker,
      policy: cfg.policy,
      repository: repo,
      issuer: cfg.app,
      checks: request.checks,
    }),
  )
  .digest("hex");
const external_id = digest + ":12345678-1234-4234-8234-123456789abc";
function fixture() {
  const repository = { full_name: repo, default_branch: "main" };
  const pull = {
    number: 7,
    state: "open",
    draft: false,
    head: { ref: "feature/new", repo: { ...repository }, sha: head },
    base: { ref: "main", sha: base, repo: { ...repository } },
  };
  const event: VerificationEvent = { action: "opened", number: 7, repository, pull_request: structuredClone(pull) };
  const checks = request.checks.map((name) => ({
    name,
    head_sha: head,
    external_id,
    status: "completed",
    conclusion: "success",
    completed_at: iso,
    app: { slug: cfg.app, id: 77 },
    details_url: "https://github.com/example/shop/actions/runs/1/attempts/1",
  }));
  const runs: any[] = [];
  const evidence: any = { total_count: 0, check_runs: [] };
  const comparison = { status: "ahead", merge_base_commit: { sha: base } };
  const receipt = { name: "Verification request accepted", conclusion: "success" };
  const history = {
    id: 23,
    display_title: "prs-verify-7-" + base + "-" + head,
    event: "pull_request_target",
    head_sha: head,
    path: ".github/workflows/ordinary.yml",
    created_at: iso,
    status: "completed",
    conclusion: "success",
  };
  let reads = 0;
  const api = vi.fn(async (path: string, payload?: object) => {
    if (path === "pulls/7") {
      reads++;
      return structuredClone(pull);
    }
    if (path === "git/ref/heads/main") return { object: { sha: base } };
    if (path === "git/commits/" + head) return { sha: head, tree: { sha: tree } };
    if (path === "compare/" + base + "..." + head) return comparison;
    if (path === "commits/" + head + "/check-runs?per_page=100") return evidence;
    if (path.startsWith("actions/workflows/ordinary.yml/runs?"))
      return { workflow_runs: runs, total_count: runs.length };
    if (path === "actions/runs/23/jobs?per_page=100") return { total_count: 1, jobs: [{ steps: [receipt] }] };
    if (path === "dispatches" && payload) return null;
    throw Error("Unexpected operation " + path);
  });
  const run = () => requestVerification(cfg, ctx, event, api, now);
  return { event, pull, api, run, checks, comparison, runs, history, receipt, evidence, reads: () => reads };
}
describe("ordinary PR trigger", () => {
  it.each(["opened", "reopened", "ready_for_review", "synchronize", "edited"])(
    "binds %s to a live PR and sends only the exact verifier payload",
    async (action) => {
      const t = fixture();
      t.event.action = action;
      t.event.changes = { base: { ref: { from: "old" } } };
      expect(await t.run()).toBe("dispatched");
      expect(t.reads()).toBeGreaterThan(1);
      expect(t.api.mock.calls.filter(([p]) => p === "dispatches")).toEqual([
        ["dispatches", { event_type: "prs-update-verification", client_payload: request }],
      ]);
    },
  );
  it.each(["draft", "fork", "stack", "audit", "title", "closed", "unexpected"])(
    "ignores %s before API access",
    async (reason) => {
      const { event, run, api } = fixture(),
        p = event.pull_request;
      if (reason === "draft") p.draft = true;
      if (reason === "fork") p.head.repo.full_name = "foreign/shop";
      if (reason === "stack") p.base.ref = "other";
      if (reason === "audit") p.head.ref = "maintenance/daily-" + base.slice(0, 12);
      if (reason === "title") event.action = "edited";
      if (reason === "closed") p.state = "closed";
      if (reason === "unexpected") event.action = "labeled";
      expect(await run()).toBe("ignored");
      expect(api).not.toHaveBeenCalled();
    },
  );
  it.each(["behind", "changed", "draft", "foreign", "moved", "tree", "late", "incomplete"])(
    "does not submit on %s",
    async (reason) => {
      const t = fixture();
      if (reason === "behind") t.comparison.merge_base_commit.sha = head;
      if (reason === "changed") t.pull.head.sha = tree;
      if (reason === "draft") t.pull.draft = true;
      if (reason === "foreign") t.pull.head.repo.full_name = "foreign/shop";
      if (reason === "incomplete") t.evidence.total_count = 101;
      const real = t.api.getMockImplementation()!;
      t.api.mockImplementation(async (path, payload) => {
        if (reason === "moved" && path === "git/ref/heads/main") return { object: { sha: head } };
        if (reason === "tree" && path === "git/commits/" + head) return { sha: head, tree: { sha: "bad" } };
        if (reason === "late" && path === "pulls/7" && t.reads()) t.pull.draft = true;
        return real(path, payload);
      });
      await expect(t.run()).rejects.toThrow();
      expect(t.api.mock.calls.some(([p]) => p === "dispatches")).toBe(false);
    },
  );
  it("uses exact App and attempt evidence and holds incomplete or mixed results", async () => {
    const t = fixture();
    Object.assign(t.evidence, { total_count: 2, check_runs: t.checks });
    expect(await t.run()).toBe("verified");
    t.checks[1].external_id = external_id.slice(0, -1) + "d";
    await expect(t.run()).rejects.toThrow();
    t.checks[1].app.id = 78;
    await expect(t.run()).rejects.toThrow();
    t.checks[0].app.id = 78;
    expect(await t.run()).toBe("dispatched");
  });
  it("suppresses an accepted dispatch while the App is running, without treating it as a pass", async () => {
    const t = fixture();
    t.runs.push(t.history);
    expect(await t.run()).toBe("requested");
    t.receipt.conclusion = "skipped";
    expect(await t.run()).toBe("dispatched");
  });
  it("ignores a receipt for a different PR head, base or workflow", async () => {
    for (const change of [
      { head_sha: base },
      { display_title: "prs-verify-7-" + tree + "-" + head },
      { path: ".github/workflows/other.yml" },
    ]) {
      const t = fixture();
      t.runs.push({ ...t.history, ...change });
      expect(await t.run()).toBe("dispatched");
    }
  });
  it("never trusts the wrong event or a candidate checkout", async () => {
    const t = fixture();
    for (const delta of [
      { event: "pull_request" },
      { sha: head },
      { ref: "refs/pull/7/merge" },
      { repository: "other/repo" },
      { workflow: "evil" },
    ])
      await expect(requestVerification(cfg, { ...ctx, ...delta }, t.event, t.api, now)).rejects.toThrow();
    expect(t.api).not.toHaveBeenCalled();
  });
});

it("exercises the job entrypoint with the job token and refuses an uncertain POST", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ordinary-"));
  const eventPath = join(dir, "event"),
    output = join(dir, "out");
  const t = fixture();
  writeFileSync(eventPath, JSON.stringify(t.event));
  try {
    for (const [key, value] of Object.entries({
      PRS_TOKEN: "job-fixture",
      PRS_APP: cfg.app,
      PRS_APP_ID: String(cfg.appId),
      PRS_REPOSITORY: repo,
      PRS_AUDIT_BRANCH: cfg.auditBranch,
      PRS_WORKER: cfg.worker,
      PRS_POLICY: cfg.policy,
      GITHUB_REPOSITORY: repo,
      GITHUB_EVENT_NAME: ctx.event,
      GITHUB_REF: ctx.ref,
      GITHUB_SHA: base,
      GITHUB_WORKFLOW_REF: ctx.workflow,
      GITHUB_RUN_ID: "32",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: output,
    }))
      vi.stubEnv(key, value);
    let status = 204;
    vi.stubGlobal("fetch", async (url: string, options: any) => {
      const root = "https://api.github.com/repos/" + repo + "/";
      expect(url.startsWith(root)).toBe(true);
      expect(options.headers.Authorization).toBe("Bearer job-fixture");
      expect(options.redirect).toBe("error");
      const result = await t.api(url.slice(root.length), options.body && JSON.parse(options.body));
      return options.method === "POST" ? new Response(null, { status }) : Response.json(result);
    });
    await import("../scripts/verify-pr/run.mjs");
    expect(readFileSync(output, "utf8")).toBe("result=dispatched\n");
    status = 503;
    vi.resetModules();
    await expect(import("../scripts/verify-pr/run.mjs")).rejects.toThrow("503");
    expect(readFileSync(output, "utf8")).toBe("result=dispatched\n");
    expect(t.api.mock.calls.filter(([path]) => path === "dispatches")).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("holds ambiguous prior dispatches without a second POST", async () => {
  const t = fixture();
  t.runs.push({ ...t.history, conclusion: "failure" });
  t.receipt.conclusion = "skipped";
  await expect(t.run()).rejects.toThrow("Reconcile");
  expect(t.api.mock.calls.some(([p]) => p === "dispatches")).toBe(false);
});
