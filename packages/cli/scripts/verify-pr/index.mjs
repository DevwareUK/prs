import { createHash } from "node:crypto";

const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const requireState = (value, message) => {
  if (!value) throw Error(message);
};
const checks = ["remote-verification", "security"];
const actions = ["opened", "reopened", "ready_for_review", "synchronize", "edited"];

function eligible(p, cfg, number) {
  return (
    p?.number === number &&
    p.state === "open" &&
    p.draft === false &&
    p.base?.ref === "main" &&
    p.base.repo?.full_name === cfg.repository &&
    p.head?.repo?.full_name === cfg.repository &&
    typeof p.head.ref === "string" &&
    !p.head.ref.startsWith(cfg.auditBranch + "-")
  );
}

// A dispatch receipt suppresses repeated events while verification runs. It has
// no authority over the two App checks. Only the trusted workflow can record it.
async function recentlyRequested(api, ctx, file, request, now) {
  const { number, baseSha, head } = request;
  const title = "prs-verify-" + number + "-" + baseSha + "-" + head;
  const since = now - 90 * 60 * 1000;
  const query = new URLSearchParams({
    event: "pull_request_target",
    created: ">=" + new Date(since).toISOString(),
    per_page: "100",
  });
  const runs = await api("actions/workflows/" + file + "/runs?" + query);
  requireState(
    Array.isArray(runs.workflow_runs) && runs.total_count === runs.workflow_runs.length,
    "Incomplete request history",
  );
  for (const run of runs.workflow_runs) {
    if (
      run.id === ctx.runId ||
      run.display_title !== title ||
      run.event !== ctx.event ||
      run.path !== ".github/workflows/" + file ||
      // The Actions API reports the PR head here. The trusted run title binds both SHAs.
      run.head_sha !== head ||
      Date.parse(run.created_at) < since
    )
      continue;
    requireState(Number.isSafeInteger(run.id), "Invalid run identity");
    const jobs = await api("actions/runs/" + run.id + "/jobs?per_page=100");
    requireState(
      Array.isArray(jobs.jobs) && jobs.total_count === jobs.jobs.length,
      "Incomplete delivery history",
    );
    if (
      jobs.jobs.some((job) =>
        job.steps?.some((s) => s.name === "Verification request accepted" && s.conclusion === "success"),
      )
    )
      return true;
    // Do not retry a lost response automatically.
    if (run.conclusion === "failure" || run.conclusion === "cancelled")
      throw Error("Reconcile prior request before retry");
  }
  return false;
}

function currentEvidence(records, cfg, request, now) {
  const { baseSha, head, tree, repository } = request;
  const { worker, policy, app: issuer } = cfg;
  const digest = createHash("sha256")
    .update(JSON.stringify({ baseSha, head, tree, worker, policy, repository, issuer, checks }))
    .digest("hex");
  requireState(
    Array.isArray(records.check_runs) && records.total_count === records.check_runs.length,
    "Incomplete check history",
  );
  const runs = records.check_runs.filter(
    (c) =>
      checks.includes(c.name) &&
      c.head_sha === head &&
      c.app?.slug === issuer &&
      c.app.id === cfg.appId &&
      c.external_id?.startsWith(digest + ":"),
  );
  if (!runs.length) return false;
  const [first] = runs;
  requireState(
    runs.length === checks.length &&
      checks.every((name) => runs.some((c) => c.name === name)) &&
      /^[0-9a-f]{64}:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        first.external_id,
      ) &&
      runs.every(
        (c) =>
          c.external_id === first.external_id &&
          c.details_url === first.details_url &&
          c.status === "completed" &&
          Number.isFinite(Date.parse(c.completed_at)) &&
          Date.parse(c.completed_at) <= now,
      ),
    "Reconcile partial or mixed verification",
  );
  if (runs.every((c) => now - Date.parse(c.completed_at) > 86400000)) return false;
  requireState(
    runs.every((c) => c.conclusion === "success" && now - Date.parse(c.completed_at) <= 86400000),
    "Reconcile failed or stale verification",
  );
  return true;
}

export async function requestVerification(cfg, ctx, event, api, now = Date.now()) {
  const { repository } = cfg;
  const prefix = repository + "/.github/workflows/";
  const file = ctx.workflow?.slice(prefix.length).split("@")[0];
  requireState(
    /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository) &&
      ctx.repository === repository &&
      event.repository?.full_name === repository &&
      event.repository.default_branch === "main" &&
      ctx.event === "pull_request_target" &&
      ctx.ref === "refs/heads/main" &&
      sha(ctx.sha) &&
      /^[-a-zA-Z0-9_]+\.ya?ml$/.test(file) &&
      ctx.workflow === prefix + file + "@refs/heads/main" &&
      Number.isSafeInteger(ctx.runId) &&
      ctx.runId > 0 &&
      ctx.attempt === 1,
    "Expected original trusted main workflow",
  );
  requireState(
    /^[a-z0-9_./-]+$/i.test(cfg.auditBranch) &&
      cfg.auditBranch &&
      /^[a-z0-9-]+$/i.test(cfg.app) &&
      Number.isSafeInteger(cfg.appId) &&
      cfg.appId > 0 &&
      /^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$/.test(cfg.worker) &&
      /^[0-9a-f]{64}$/.test(cfg.policy),
    "Invalid site configuration",
  );
  const { number, pull_request: p, action } = event;
  if (
    !actions.includes(action) ||
    (action === "edited" && !event.changes?.base?.ref?.from) ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    !eligible(p, cfg, number)
  )
    return "ignored";
  const baseSha = ctx.sha,
    head = p.head.sha;
  requireState(p.base.sha === baseSha && sha(head) && head !== baseSha, "Stale event");
  async function confirm() {
    const live = await api("pulls/" + number);
    requireState(
      eligible(live, cfg, number) &&
        live.head.sha === head &&
        live.head.ref === p.head.ref &&
        live.base.sha === baseSha &&
        (await api("git/ref/heads/main")).object?.sha === baseSha,
      "PR or main changed",
    );
  }
  await confirm();
  const commit = await api("git/commits/" + head);
  const tree = commit.tree?.sha;
  const compare = await api("compare/" + baseSha + "..." + head);
  requireState(
    commit.sha === head &&
      sha(tree) &&
      compare.status === "ahead" &&
      compare.merge_base_commit?.sha === baseSha,
    "Refresh branch onto current main",
  );
  const request = { version: 1, repository, number, baseSha, head, tree, checks };
  if (currentEvidence(await api("commits/" + head + "/check-runs?per_page=100"), cfg, request, now))
    return "verified";
  if (await recentlyRequested(api, ctx, file, request, now)) return "requested";
  await confirm();
  await api("dispatches", { event_type: "prs-update-verification", client_payload: request });
  return "dispatched";
}
