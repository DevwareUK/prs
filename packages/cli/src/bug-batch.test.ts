import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBug } from "./commands/bug";
import { hash } from "./update-lifecycle-plan";
import { verificationDigest } from "./pr-verification";

const io = vi.hoisted(() => ({
  api: vi.fn(), git: vi.fn(), policy: vi.fn(), compose: vi.fn(), local: vi.fn(),
}));
vi.mock("./github-client", () => ({ createGitHubClient: () => ({ run: io.api }) }));
vi.mock("./update-lifecycle-edits", () => ({ git: io.git }));
vi.mock("./bug-policy", () => ({ readBugPolicy: io.policy }));
vi.mock("./bug-composition", () => ({ composeRepairs: io.compose, composeLocalRepairs: io.local }));

const repository = "org/demo", baseSha = "a".repeat(40), head = "b".repeat(40), tree = "c".repeat(40);
const day = "2026-01-01", author = "publisher", number = 20;
const policy = {
  repository, enabled: true, autoMerge: false, reviewers: ["Reviewer", "publisher", "agent[bot]"],
  verification: {
    checkApp: "trusted", requiredChecks: ["security", "remote-verification"], maxAgeSeconds: 3600,
    verificationWorker: "worker@sha256:" + "e".repeat(64), verificationPolicy: "d".repeat(64),
  },
};
const claim = (issue: number) => ({
  issue, repository, day, attempt: "00000000-0000-4000-8000-00000000000" + issue,
});
const members = [1, 2].map(issue => ({
  issue, attempt: claim(issue).attempt, claimDigest: hash(JSON.stringify(claim(issue))),
  commit: issue === 2 ? head : "f".repeat(40), evidenceDigest: String(issue).repeat(64),
}));
const composition = { version: 1, repository, day, baseSha, head, tree, members, digest: "7".repeat(64) };
const publication = { author, body: "Two bounded display repairs." };
const packets = members.map(({ attempt }) => ({ attempt }));
const grants = members.map(({ issue }) => ({ issue, caseReviewed: false, actions: ["prepare"] }));
let dir: string, cwd: string;
const put = (name: string, value: unknown) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
};
const call = async (...args: string[]) => runBug([...args, "--state-dir", dir, "--json"], cwd);
const batch = async (publish = false) => call("batch", "--file", join(dir, "manifest"), "--grant",
  join(dir, "grant"), ...(publish ? ["--publish"] : []));
const inspect = async (target: unknown, ...args: string[]) => call("batch-verify", "--file", put("target", target), ...args);

function fixture() {
  put("manifest", { version: 1, packets, publication });
  put("grant", { version: 1, grants });
  io.compose.mockResolvedValue(composition);
  io.local.mockReturnValue(composition);
  io.policy.mockReturnValue(policy);
  const repo = { full_name: repository };
  const pull = {
    number, title: "", body: "", draft: false, state: "open", merged: false, merged_at: null, user: { login: author },
    base: { ref: "main", sha: baseSha, repo }, head: { ref: "", sha: head, repo },
  };
  const remote = { origin: repository, tip: baseSha, branch: "", tree, pulls: [] as typeof pull[], lost: "", pushes: 0, posts: 0 };
  const id = verificationDigest({ ...policy.verification, repository },
    { repository, baseSha, head, tree, number, author, branch: "" }) + ":12345678-1234-4234-8234-123456789abc";
  const checks = policy.verification.requiredChecks.map(name => ({
    name, head_sha: head, status: "completed", conclusion: "success", app: { slug: "trusted" },
    external_id: id, details_url: "https://github.com/org/demo/actions/runs/1", completed_at: new Date().toISOString(),
  }));
  io.git.mockImplementation((_: string, op: string, ...args: string[]) => {
    if (op === "remote") return "https://github.com/" + remote.origin;
    if (op === "ls-remote") return remote.branch;
    if (op !== "push") throw Error(op);
    remote.pushes++;
    const ref = args.at(-1)!.split(":")[1];
    expect(args).toEqual(["--no-follow-tags", "--force-with-lease=" + ref + ":", "origin", head + ":" + ref]);
    remote.branch = ref.slice("refs/heads/".length);
    if (remote.lost === "push") throw Error("lost push");
  });
  io.api.mockImplementation((argv: string[], _: string, input?: string) => {
    const path = argv[3].replace("repos/" + repository + "/", "");
    if (path === "pulls" && argv.includes("POST")) {
      remote.posts++;
      const body = JSON.parse(input!);
      expect(body).toEqual({ head: remote.branch, base: "main", title: expect.any(String), body: expect.any(String) });
      Object.assign(pull, { title: body.title, body: body.body });
      pull.head.ref = body.head;
      remote.pulls.push(pull);
      if (remote.lost === "post") throw Error("lost post");
      return JSON.stringify(pull);
    }
    expect(argv).toContain("GET");
    if (path.startsWith("pulls?state=all&head=")) return JSON.stringify(remote.pulls);
    if (path === "pulls/" + number) return JSON.stringify(pull);
    if (path === "git/ref/heads/main") return JSON.stringify({ object: { sha: remote.tip } });
    if (remote.branch && path === "git/ref/heads/" + remote.branch) return JSON.stringify({ object: { sha: head } });
    if (path === "git/commits/" + head) return JSON.stringify({ sha: head, tree: { sha: remote.tree } });
    if (path === "compare/" + baseSha + "..." + head)
      return JSON.stringify({ status: "ahead", merge_base_commit: { sha: baseSha } });
    if (path.startsWith("commits/" + head + "/check-runs?"))
      return JSON.stringify({ check_runs: checks, total_count: checks.length });
    throw Error("Unexpected call " + path);
  });
  return { remote, pull, checks, id };
}
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "prs-batch-")));
  cwd = join(dir, "repo");
  mkdirSync(cwd);
});
afterEach(() => {
  vi.resetAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
async function approve(reviewer = "reviewer") {
  const preview = await batch();
  if (!("digest" in preview)) throw Error("Expected digest");
  put("grant", { version: 1, grants, approval: { digest: preview.digest, reviewer } });
  return preview;
}

test("one approval binds the ordered reviews, exact aggregate, author and non-closing copy", async () => {
  const { remote, pull } = fixture();
  const preview = await approve();
  expect(preview).toMatchObject({ status: "prepared", baseSha, head, tree, members, repository, day, author });
  expect(readdirSync(dir).sort()).toEqual(["grant", "manifest", "repo"]);
  expect(remote.pushes).toBe(0);
  const published = await batch(true);
  expect(published).toMatchObject({ status: "published", target: {
    repository, head, baseSha, author, members, day, tree, number, branch: "repair/batch-" + preview.digest,
  } });
  expect(pull.body).toContain("Refs #1");
  expect(pull.body).toContain("Refs #2");
  expect(pull.body).not.toContain(members[0].attempt);
  expect(await batch(true)).toEqual({ ...published, status: "reconciled" });
  expect(remote).toMatchObject({ pushes: 1, posts: 1 });
  expect(readdirSync(dir)).toEqual(expect.arrayContaining(members.map(m => m.attempt + ".push")));
});

test.each(["Publisher", "agent[bot]", "stranger", ""])("rejects untrusted reviewer %s", async reviewer => {
  const { remote } = fixture();
  await approve(reviewer);
  await expect(batch(true)).rejects.toThrow(/approval/i);
  expect(remote.pushes).toBe(0);
});
test("missing, superseded or closing copy cannot authorize writes", async () => {
  const { remote } = fixture();
  await expect(batch(true)).rejects.toThrow();
  await approve();
  for (const body of ["Changed", "Fixes: #1", "CLOSES org/demo#2", "Resolved https://github.com/org/demo/issues/1"]) {
    put("manifest", { version: 1, packets, publication: { author, body } });
    await expect(batch(true)).rejects.toThrow();
  }
  put("manifest", { version: 1, packets, publication });
  for (const drift of [{ members: [...members].reverse() }, { tree: head }, { day: "2026-01-02" }]) {
    io.local.mockReturnValue({ ...composition, ...drift });
    io.compose.mockResolvedValue({ ...composition, ...drift });
    await expect(batch(true)).rejects.toThrow();
  }
  expect(remote.pushes).toBe(0);
});

test.each(["push", "post"])("lost %s response reconciles without duplicate mutations", async lost => {
  const { remote } = fixture();
  await approve();
  remote.lost = lost;
  await expect(batch(true)).rejects.toThrow("lost " + lost);
  if (lost === "post") io.compose.mockRejectedValue(Error("PR now linked"));
  await expect(batch(true)).resolves.toMatchObject({ status: lost === "post" ? "reconciled" : "published" });
  expect(remote).toMatchObject({ pushes: 1, posts: 1 });
  remote.pulls = [];
  await expect(batch(true)).rejects.toThrow();
  expect(remote.posts).toBe(1);
});
test("claim already owned by an individual or other batch blocks the entire group", async () => {
  const { remote } = fixture();
  await approve();
  put(members[1].attempt + ".push", { target: { issue: 2, head } });
  await expect(batch(true)).rejects.toThrow();
  expect(remote).toMatchObject({ pushes: 0, posts: 0 });
  expect(readdirSync(dir)).not.toContain(members[0].attempt + ".push");
});
test("racing publishers submit at most once", async () => {
  const { remote } = fixture();
  await approve();
  await Promise.allSettled([batch(true), batch(true)]);
  expect(remote).toMatchObject({ pushes: 1, posts: 1 });
});
test("a changed live handoff after the push prevents opening", async () => {
  const { remote } = fixture();
  await approve();
  io.compose.mockImplementation(async () => {
    if (remote.pushes) throw Error("Changed handoff");
    return composition;
  });
  await expect(batch(true)).rejects.toThrow("Changed handoff");
  expect(remote).toMatchObject({ pushes: 1, posts: 0 });
});
test("inspection binds the immutable receipt and current PR to two checks from one attempt", async () => {
  const { remote, checks, pull, id } = fixture();
  await approve();
  const result = await batch(true);
  if (!("target" in result)) throw Error("Expected published target");
  const { target } = result;
  await expect(inspect(target)).resolves.toEqual({ status: "verified", target, attempt: { id, url: checks[0].details_url } });
  await expect(inspect(target, "--dispatch")).rejects.toThrow();
  await expect(inspect({ ...target, members: members.slice(1) })).rejects.toThrow();
  for (const [obj, key, value] of [
    [remote, "origin", "other/demo"], [remote, "tip", head], [remote, "tree", baseSha], [pull, "draft", true], [pull.user, "login", "other"],
    [pull.head, "sha", baseSha], [pull.head, "repo", { full_name: "fork/demo" }], [pull, "body", "Closes #2"],
    [checks[0], "external_id", id.slice(0, -1) + "0"], [checks[1], "conclusion", "failure"],
    [checks[0], "app", { slug: "other" }], [checks[0], "completed_at", "2020-01-01T00:00:00Z"],
  ] as const) {
    const prior = Reflect.get(obj, key);
    Reflect.set(obj, key, value);
    await expect(inspect(target)).rejects.toThrow();
    Reflect.set(obj, key, prior);
  }
  checks.pop();
  await expect(inspect(target)).rejects.toThrow();
  expect(remote).toMatchObject({ posts: 1, pushes: 1 });
});

test("missing policy pins or duplicate check names prevent publication before reserving any member", async () => {
  const { remote } = fixture();
  await approve();
  for (const patch of [{ verificationWorker: undefined }, { requiredChecks: ["security", "security"] }]) {
    io.policy.mockReturnValue({ ...policy, verification: { ...policy.verification, ...patch } });
    await expect(batch(true)).rejects.toThrow();
  }
  expect(remote.pushes).toBe(0);
});
test("publication stops on a changed main or withdrawn grant", async () => {
  const { remote } = fixture();
  await approve();
  remote.tip = head;
  await expect(batch(true)).rejects.toThrow();
  expect(readdirSync(dir).some(name => name.startsWith("batch-day."))).toBe(false);
  remote.tip = baseSha;
  io.compose.mockImplementation(async () => {
    put("grant", { version: 1, grants });
    return composition;
  });
  await expect(batch(true)).rejects.toThrow();
  expect(remote.pushes).toBe(0);
  expect(readdirSync(dir).some(name => name.startsWith("batch-day."))).toBe(false);
});

test("batch workflows require an enabled PR-only policy", async () => {
  const { remote } = fixture();
  await approve();
  for (const patch of [{ autoMerge: true }, { enabled: false }]) {
    io.policy.mockReturnValue({ ...policy, ...patch });
    await expect(batch()).rejects.toThrow();
    await expect(batch(true)).rejects.toThrow();
  }
  expect(remote.pushes).toBe(0);
});
test("incomplete intents, changed publication or multiple matching PRs never replay writes", async () => {
  const { remote, pull } = fixture();
  const { digest } = await approve();
  await batch(true);
  remote.pulls.push(pull);
  await expect(batch(true)).rejects.toThrow();
  remote.pulls.pop();
  pull.title += " changed";
  await expect(batch(true)).rejects.toThrow();
  writeFileSync(join(dir, "batch." + digest + ".open"), "{");
  remote.pulls = [];
  await expect(batch(true)).rejects.toThrow();
  expect(remote).toMatchObject({ pushes: 1, posts: 1 });
});

async function dailyFixture() {
  const { remote, pull } = fixture();
  for (const { attempt, issue } of members)
    put("repair." + hash(repository) + "." + attempt + ".claim", claim(issue));
  const resolve = (index: number, attempt = members[index].attempt) =>
    put("repair." + hash(repository) + "." + members[index].attempt + ".claim.resolved", { attempt });
  const other = { ...composition, digest: "9".repeat(64), members: [
    { ...members[1], issue: 3, attempt: claim(3).attempt, claimDigest: hash(JSON.stringify(claim(3))) },
  ] };
  const choose = (_cwd: string, _state: string, input: typeof packets) =>
    input[0].attempt === claim(3).attempt ? other : composition;
  io.compose.mockImplementation(choose);
  io.local.mockImplementation(choose);
  const git = io.git.getMockImplementation()!;
  io.git.mockImplementation((cwd: string, op: string, ...args: string[]) =>
    op === "ls-remote" && args[1] !== "refs/heads/" + remote.branch ? "" : git(cwd, op, ...args));
  const api = io.api.getMockImplementation()!;
  const history = new Map<number, typeof pull>();
  io.api.mockImplementation((argv: string[], reason: string, input?: string) => {
    const path = argv[3].replace("repos/" + repository + "/", "");
    if (path.startsWith("pulls?state=all&head=")) {
      const branch = decodeURIComponent(path.split("head=")[1]).split(":")[1];
      return JSON.stringify([...history.values()].filter(pr => pr.head.ref === branch));
    }
    if (path.startsWith("pulls/")) return JSON.stringify(history.get(Number(path.split("/")[1])));
    if (path === "pulls" && argv.includes("POST")) {
      pull.number = number + history.size;
      const result = api(argv, reason, input);
      history.set(pull.number, JSON.parse(result));
      return result;
    }
    return api(argv, reason, input);
  });
  await approve();
  const file = put("other-manifest", { version: 1, packets: [{ attempt: claim(3).attempt }], publication });
  const otherGrant = { version: 1, grants: [{ ...grants[0], issue: 3 }] };
  const grant = put("other-grant", otherGrant);
  const otherBatch = (publish = true) => call("batch", "--file", file, "--grant", grant, ...(publish ? ["--publish"] : []));
  const preview = await otherBatch(false);
  if (!("digest" in preview)) throw Error("Missing competing batch");
  put("other-grant", { ...otherGrant, approval: { digest: preview.digest, reviewer: "reviewer" } });
  return { remote, history, resolve, otherBatch };
}

test("disjoint batches racing on one policy day cannot push competing branches", async () => {
  const { remote, otherBatch } = await dailyFixture();
  const results = await Promise.allSettled([batch(true), otherBatch()]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(remote).toMatchObject({ pushes: 1, posts: 1 });
});
test("an uncertain push holds the entire day, even for an unrelated approved batch", async () => {
  const { remote, otherBatch } = await dailyFixture();
  remote.lost = "push";
  await expect(batch(true)).rejects.toThrow("lost push");
  remote.lost = "";
  await expect(otherBatch()).rejects.toThrow();
  expect(remote).toMatchObject({ pushes: 1, posts: 0 });
  expect(await batch(true)).toMatchObject({ status: "published" });
});
test("only a proven unmerged closure and reconciliation of every claim release the day for a fresh batch", async () => {
  const { remote, history, resolve, otherBatch } = await dailyFixture();
  await batch(true);
  const old = history.get(number)!;
  await expect(otherBatch()).rejects.toThrow();
  old.state = "closed";
  resolve(0);
  await expect(otherBatch()).rejects.toThrow();
  resolve(1, members[0].attempt);
  await expect(otherBatch()).rejects.toThrow();
  resolve(1);
  for (const [obj, key, value] of [
    [old, "state", "open"], [old, "merged", true], [old, "merged_at", "2026-01-01T12:00:00Z"],
    [old, "number", number + 1], [old.user, "login", "someone-else"], [old.head, "sha", baseSha],
    [old.head, "repo", { full_name: "fork/demo" }], [old.base, "ref", "release"],
  ] as const) {
    const prior = Reflect.get(obj, key);
    Reflect.set(obj, key, value);
    await expect(otherBatch()).rejects.toThrow();
    Reflect.set(obj, key, prior);
  }
  expect(remote).toMatchObject({ pushes: 1, posts: 1 });
  expect(await otherBatch()).toMatchObject({ status: "published", target: { number: number + 1 } });
  expect(await otherBatch()).toMatchObject({ status: "reconciled" });
  await expect(batch(true)).rejects.toThrow();
  expect(remote).toMatchObject({ pushes: 2, posts: 2 });
});


test("an interrupted daily reservation without a push intent needs operator reconciliation", async () => {
  const { remote, otherBatch } = await dailyFixture();
  const { digest, branch } = await approve();
  put("batch-day." + hash(repository) + "." + day + ".0", { ...composition, author, digest, branch });
  await expect(batch(true)).rejects.toThrow();
  await expect(otherBatch()).rejects.toThrow();
  expect(remote).toMatchObject({ pushes: 0, posts: 0 });
});
