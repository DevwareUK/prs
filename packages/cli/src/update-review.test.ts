import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateUpdateHandoff } from "./update-handoff";
import { hash, planUpdates, verificationPins } from "./update-lifecycle-plan";
import { executeLifecycle, type Live, type Mode } from "./update-lifecycle-run";

const handoff = readFileSync("docs/examples/update-handoff.json");
const coverage = readFileSync("docs/examples/update-coverage.json");
const { repository, baseSha, updates } = JSON.parse(handoff.toString());
const login = "reviewer[bot]",
  token = "ghs_fixture_only";
const tree = "b".repeat(40),
  head = "a".repeat(40);
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prs-review-"));
  vi.useFakeTimers().setSystemTime(new Date("2026-11-27T12:10:00Z"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const policy = {
    version: 1,
    repository,
    enabled: true,
    autoMerge: true,
    branch: "maintenance/daily",
    requiredChecks: ["security", "remote-verification"],
    checkApp: "independent-ci",
    verificationWorker: "example/worker@sha256:" + "d".repeat(64),
    verificationPolicy: "e".repeat(64),
    owner: "web",
    releasePath: "site",
    reviewers: [login],
    maxAgeSeconds: 86400,
    automaticUpdates: { patch: true, minor: true, major: false },
    exceptions: {} as Record<string, string>,
  };
  const verified = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  const inventory = {
    version: 1,
    components: updates.map((u: any) => ({ type: u.ecosystem, path: u.path, owner: u.owner })),
  };
  const plan = planUpdates(policy, inventory, inventory, verified, hash(handoff));
  const candidate = {
    repository,
    baseSha,
    head,
    tree,
    branch: policy.branch + "-" + baseSha.slice(0, 12),
    number: 9,
    author: "robot",
  };
  const id =
    hash(
      JSON.stringify({
        baseSha,
        head,
        tree,
        ...verificationPins(policy),
        repository,
        issuer: policy.checkApp,
        checks: [...policy.requiredChecks].sort(),
      }),
    ) + ":12345678-1234-4234-8234-123456789abc";
  const time = new Date().toISOString();
  const live: Live = {
    ...candidate,
    tip: baseSha,
    closed: false,
    mergeable: true,
    unresolved: false,
    strict: true,
    checks: policy.requiredChecks.map((name) => ({
      name,
      head_sha: head,
      external_id: id,
      app: { slug: policy.checkApp },
      status: "completed",
      conclusion: "success",
      completed_at: time,
    })),
    reviews: [],
  };
  const receipt = { id: 36, user: { login }, commit_id: head, state: "APPROVED", submitted_at: time };
  const submit = vi.fn(async () => {
    live.reviews.push(receipt);
    return Response.json(receipt, { status: 200 });
  });
  vi.stubGlobal("fetch", submit);
  let pushed = false,
    opened = false;
  const provider = {
    confirm: vi.fn(),
    issues: vi.fn(() => [11]),
    build: vi.fn(() => ({ head, tree })),
    branchHead: () => (pushed ? head : null),
    push: () => {
      pushed = true;
    },
    pulls: () => (opened ? [candidate] : []),
    open: () => {
      opened = true;
    },
    pull: () => candidate,
    requestReview: vi.fn(),
    requestVerification: vi.fn(),
    live: vi.fn(() => live),
    reproduce: vi.fn(() => tree),
    merge: vi.fn(),
    landed: () => null,
  };
  const auth = { login, repository, token };
  const run = (mode: Mode) => executeLifecycle(mode, plan, dir, provider, auth);
  const prepare = () => {
    run("prepare");
    run("verify");
  };
  return { plan, run, prepare, auth, provider, submit, live, receipt, candidate };
}

it("reproduces the exact lock tree between fresh reads, approves once and never merges", async () => {
  const { run, prepare, provider, submit } = fixture();
  prepare();
  for (let i = 0; i < 2; i++)
    expect(await run("review")).toMatchObject({ status: "reviewed", number: 9, head });
  expect(provider.live.mock.invocationCallOrder[0]).toBeLessThan(
    provider.reproduce.mock.invocationCallOrder[0],
  );
  expect(provider.reproduce.mock.invocationCallOrder[0]).toBeLessThan(
    provider.live.mock.invocationCallOrder[1],
  );
  expect(provider.live.mock.invocationCallOrder[1]).toBeLessThan(submit.mock.invocationCallOrder[0]);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(
    "https://api.github.com/repos/example/commerce/pulls/9/reviews",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: expect.objectContaining({ Authorization: "Bearer " + token }),
      body: JSON.stringify({ commit_id: head, event: "APPROVE" }),
    }),
  );
  expect(provider.merge).not.toHaveBeenCalled();
  for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), "utf8")).not.toContain(token);
});

it.each(["ghs_fixture.header-1.payload_2.signature", "ghs_aZ09-._~+/=="])(
  "submits a valid installation bearer unchanged (case %#)",
  async (value) => {
    const { auth, prepare, run, submit } = fixture();
    auth.token = value;
    prepare();
    expect(await run("review")).toMatchObject({ status: "reviewed", head });
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(
      "https://api.github.com/repos/example/commerce/pulls/9/reviews",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer " + value }) }),
    );
  },
);

it.each([
  "ghp_fixture",
  "GHS_fixture",
  "ghs_",
  "ghs_==",
  "ghs_=a",
  "ghs_a=b",
  " ghs_a",
  "ghs_a ",
  "ghs_a b",
  "ghs_a\tb",
  "ghs_a\n",
  "ghs_a\r\nX-Test: injected",
  "ghs_a:b",
  "ghs_a%20",
  "ghs_é",
])("rejects a malformed installation bearer before submission (case %#)", (value) => {
  const { auth, prepare, run, provider, submit } = fixture();
  auth.token = value;
  prepare();
  expect(() => run("review")).toThrow(/independent review App/);
  expect(provider.reproduce).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  "repository",
  "login",
  "human",
  "author",
  "exception",
  "unsupported",
  "tree",
  "stale",
  "checks",
  "strict",
  "unresolved",
  "changes",
  "issues",
  "attempt",
  "dispatch",
  "candidate",
  "missing token",
  "expired",
  "prior approval",
])("refuses review on %s", async (reason) => {
  const { run, auth, provider, live, submit, plan, receipt, candidate } = fixture();
  if (reason === "repository") auth.repository = "elsewhere/repo";
  if (reason === "login") auth.login = "wrong[bot]";
  if (reason === "human") plan.policy.reviewers.push("alice");
  if (reason === "author") candidate.author = live.author = login;
  if (reason === "exception") plan.policy.exceptions[plan.updates[0].package] = "patch-only";
  if (reason === "unsupported") plan.updates[0].ecosystem = "docker";
  if (reason === "missing token") auth.token = "";
  run("prepare");
  if (reason !== "dispatch") {
    if (reason === "author") return expect(() => run("verify")).toThrow(/independent/);
    run("verify");
  }
  if (reason === "tree") provider.reproduce.mockReturnValue("c".repeat(40));
  if (reason === "stale")
    provider.reproduce.mockImplementation(() => {
      live.head = "c".repeat(40);
      return tree;
    });
  if (reason === "checks") live.checks.pop();
  if (reason === "strict") live.strict = false;
  if (reason === "unresolved") live.unresolved = true;
  if (reason === "changes")
    live.reviews.push({ ...receipt, state: "CHANGES_REQUESTED", user: { login: "alice" } });
  if (reason === "prior approval") live.reviews.push(receipt);
  if (reason === "issues") provider.issues.mockReturnValue([12]);
  if (reason === "attempt")
    provider.reproduce.mockImplementation(() => {
      for (const c of live.checks) c.external_id = c.external_id!.replace(/c$/, "d");
      return tree;
    });
  if (reason === "candidate") candidate.number++;
  if (reason === "expired") live.checks[0].completed_at = "2021-01-01T00:00:00Z";
  await expect(async () => run("review")).rejects.toThrow();
  expect(submit).not.toHaveBeenCalled();
});

it("holds an uncertain write without resending or leaking network diagnostics, then reconciles its receipt", async () => {
  const { run, prepare, submit, live, receipt } = fixture();
  prepare();
  submit.mockRejectedValueOnce(new Error(token));
  await expect(async () => run("review")).rejects.toThrow(/uncertain/i);
  await expect(async () => run("review")).rejects.toThrow(/unresolved/i);
  live.reviews.push(receipt);
  expect(await run("review")).toMatchObject({ status: "reviewed" });
  expect(submit).toHaveBeenCalledOnce();
});

it.each(["login", "commit", "state", "absent", "duplicate", "malformed", "mismatched ID"])(
  "holds a mismatched review receipt (%s)",
  async (reason) => {
    const { run, prepare, submit, receipt, live } = fixture();
    prepare();
    submit.mockImplementationOnce(async () => {
      if (reason === "login") receipt.user.login = "impostor[bot]";
      if (reason === "commit") receipt.commit_id = baseSha;
      if (reason === "state") receipt.state = "COMMENTED";
      if (reason !== "absent") live.reviews.push(receipt);
      if (reason === "duplicate") live.reviews.push(receipt);
      if (reason === "malformed") return Response.json(null);
      if (reason === "mismatched ID") return Response.json({ ...receipt, id: 37 });
      return Response.json(receipt);
    });
    await expect(async () => run("review")).rejects.toThrow();
    expect(submit).toHaveBeenCalledOnce();
  },
);

it("rejects missing completion receipts even after the dispatch intent was recorded", async () => {
  const { run, submit, provider } = fixture();
  run("prepare");
  provider.requestVerification.mockImplementationOnce(() => {
    throw Error("response lost");
  });
  expect(() => run("verify")).toThrow("response lost");
  await expect(async () => run("review")).rejects.toThrow(/unresolved/i);
  expect(submit).not.toHaveBeenCalled();
});

it("cannot approve a review already bound to a different candidate", async () => {
  const { run, prepare, candidate, submit } = fixture();
  prepare();
  candidate.number = 10;
  await expect(async () => run("review")).rejects.toThrow(/changed/i);
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  "lost approval",
  "different attempt",
  "replaced review",
  "second read",
  "missing intent",
  "binding",
])("prevents a merge from bypassing the review journal on %s", async (reason) => {
  const { run, prepare, submit, live, provider, receipt } = fixture();
  prepare();
  if (reason === "lost approval") {
    submit.mockRejectedValueOnce(new Error("timeout"));
    await expect(async () => run("review")).rejects.toThrow(/uncertain/i);
    live.reviews.push(receipt);
  } else await run("review");
  if (reason === "different attempt")
    for (const check of live.checks) check.external_id = check.external_id!.replace(/c$/, "d");
  if (reason === "replaced review") receipt.id++;
  if (reason === "second read") {
    const changed = structuredClone(live);
    changed.reviews[0].id = 100;
    provider.live.mockReturnValueOnce(live).mockReturnValueOnce(changed);
  }
  const intent = join(dir, baseSha + ".approval.json");
  if (reason === "missing intent") rmSync(intent);
  if (reason === "binding") {
    const data = JSON.parse(readFileSync(intent, "utf8"));
    writeFileSync(intent, JSON.stringify({ ...data, binding: "different" }));
  }
  expect(() => run("merge")).toThrow();
  expect(provider.merge).not.toHaveBeenCalled();
});

function scopedReview() {
  const scenario = fixture();
  scenario.plan.updates[0].proof = {
    baseSha256: "a".repeat(64), candidateSha256: "b".repeat(64), solverVersion: "11.21.3",
  };
  scenario.prepare();
  return scenario;
}

it("requires independent reproduction receipts for scoped updates even with an external approval", () => {
  const { run, live, receipt, provider } = scopedReview();
  live.reviews.push(receipt);
  expect(() => run("merge")).toThrow(/Unresolved update attempt/);
  expect(provider.merge).not.toHaveBeenCalled();
});

it.each([1, 2])("rechecks unique maintenance work on scoped merge read %i", async (index) => {
  const { run, provider, candidate } = scopedReview();
  await run("review");
  let calls = 0;
  provider.pulls = () => ++calls === index ? [candidate, { ...candidate, number: 27 }] : [candidate];
  expect(() => run("merge")).toThrow(/Ambiguous maintenance work/);
  expect(provider.merge).not.toHaveBeenCalled();
});

it("holds a scoped merge if a verification dispatch receipt is missing", async () => {
  const { run, provider } = scopedReview();
  await run("review");
  rmSync(join(dir, baseSha + ".verification-requested.json"));
  expect(() => run("merge")).toThrow(/Unresolved update attempt/);
  expect(provider.merge).not.toHaveBeenCalled();
});

it("merges a scoped tree after independent reproduction with the same receipts", async () => {
  const { run, provider } = scopedReview();
  await run("review");
  Object.assign(provider, { landed: () => ({ head, tree, baseSha, sha: "c".repeat(40) }) });
  expect(run("merge")).toMatchObject({ status: "merged", deployed: false });
  expect(provider.reproduce).toHaveBeenCalledOnce();
  expect(provider.merge).toHaveBeenCalledOnce();
});

it("rejects a security edit lacking the signed batch before contacting the forge", () => {
  const { plan, run, provider } = fixture();
  plan.updates[0].risk = "security";
  expect(() => run("prepare")).toThrow(/security/i);
  expect(provider.build).not.toHaveBeenCalled();
});
