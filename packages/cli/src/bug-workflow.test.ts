import { expect, test, vi, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BugObservationV1 } from "@prs/contracts";
import { batchBug, verifyBugBatch } from "./bug-batch";
import { auditLive } from "./bug-audit";
import { selectBug } from "./bug-selection";
import { candidateBug } from "./bug-candidate";
import { recordBugOutcome } from "./bug-outcome";
import { verifyBug } from "./bug-verification";
import { verificationDigest } from "./pr-verification";
import { git } from "./update-lifecycle-edits";
import { hash } from "./update-lifecycle-plan";

const io = vi.hoisted(() => ({ read: vi.fn(), api: vi.fn(), context: vi.fn(), push: vi.fn() }));
vi.mock("./github-client", () => ({ createGitHubClient: () => ({ request: io.read, run: io.api }) }));
vi.mock("./cli-context", () => ({
  getIssueTracker: () => ({
    type: "github",
    getRepositoryIdentity: () => ({ url: "https://github.com/org/demo" }),
  }),
  getIssuePullRequestLinks: () => ({}),
}));
vi.mock("./issue-context-tool", () => ({ contextIssueTool: io.context }));
vi.mock("./update-lifecycle-edits", async (importOriginal) => {
  const real = await importOriginal<typeof import("./update-lifecycle-edits")>();
  return {
    ...real,
    git: (cwd: string, ...args: string[]) => {
      if (args[0] === "push") return io.push(...args);
      if (args[0] === "ls-remote") return "";
      return real.git(cwd, ...args);
    },
  };
});

let root: string;
afterEach(() => {
  vi.resetAllMocks();
  if (root) rmSync(root, { recursive: true, force: true });
});
async function fixture(batch = false) {
  root = realpathSync(mkdtempSync(join(tmpdir(), "prs-fixture-")));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const gitIn = (...args: string[]) => git(cwd, ...args);
  gitIn("init", "-b", "main");
  gitIn("config", "user.name", "Fixture");
  gitIn("config", "user.email", "fixture@example.org");
  gitIn("config", "commit.gpgSign", "false");
  gitIn("remote", "add", "origin", "https://github.com/org/demo.git");
  const repository = "org/demo",
    issue = 12,
    profile = "display",
    fingerprint = "gallery";
  const verification = {
    checkApp: "trusted",
    requiredChecks: ["security", "remote-verification"],
    verificationWorker: "registry/worker@sha256:" + "e".repeat(64),
    verificationPolicy: "d".repeat(64),
    maxAgeSeconds: 3600,
  };
  const policy = {
    version: 1,
    repository,
    enabled: true,
    autoMerge: false,
    timeZone: "UTC",
    dailyLimit: batch ? 2 : 1,
    areas: { gallery: { paths: ["src/**"], risk: "low", profile } },
    deniedPaths: [],
    reviewers: batch ? ["independent"] : [],
    verification,
  };
  mkdirSync(join(cwd, ".prs"));
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, ".prs/bug-policy.json"), JSON.stringify(policy));
  writeFileSync(join(cwd, "src/grid.js"), "module.exports = false");
  gitIn("add", "-f", ".prs/bug-policy.json", "src");
  gitIn("commit", "-m", "base");
  const baseSha = gitIn("rev-parse", "HEAD");
  gitIn("update-ref", "refs/remotes/origin/main", baseSha);
  const row = { number: issue, state: "open", assignees: [], body: "<!-- prs:bug:gallery -->" };
  const context = {
    status: "ready",
    issue: row,
    comments: [{ body: "<!-- prs:issue-spec -->\nApproved" }, { body: "<!-- prs:issue-plan -->\nReproduce" }],
    linkedPullRequests: [],
    linkedPullRequestsStatus: { status: "available" },
  };
  io.context.mockResolvedValue(context);
  const live = { ...row, assignees: [] as object[] };
  io.read.mockImplementation(async (path: string) => ({
    ok: true,
    json: async () => {
      if (path.endsWith("heads/main")) return { object: { sha: baseSha } };
      if (path.includes("issues?")) return [row];
      if (path.endsWith("issues/12")) return live;
      throw Error(path);
    },
  }));
  const observedAt = "2025-01-03T00:00:00Z";
  const common = {
    version: 1,
    repository,
    baseSha,
    observedAt,
    area: "gallery",
    severity: "low",
    fingerprint,
    evidence: ["fixture:grid"],
  };
  const manual = BugObservationV1.parse({ ...common, source: "github", issue });
  const monitor = BugObservationV1.parse({
    ...common,
    source: "monitor",
    release: baseSha,
    count: 2,
    start: "2025-01-01T00:00:00Z",
    end: "2025-01-02T00:00:00Z",
    coverage: "complete",
  });
  const handoff = (await auditLive(cwd, manual)).handoff!;
  const paths = ["src/grid.js", "src/grid.test.js"];
  const backlog = [{ handoff, paths, confirmedAt: observedAt }];
  const put = (name: string, value: unknown) => {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return path;
  };
  const scope = {
    repository,
    issue,
    baseSha,
    actions: ["prepare", "publish"],
    caseReviewed: false,
    day: new Date().toISOString().slice(0, 10),
    handoffDigest: hash(JSON.stringify(handoff)),
  };
  const claim = { state: root, grant: put("grant", scope) };
  return {
    cwd,
    gitIn,
    repository,
    issue,
    profile,
    verification,
    baseSha,
    manual,
    monitor,
    context,
    live,
    handoff,
    backlog,
    put,
    claim,
    scope,
    paths,
  };
}
test("recheck issue during paging and bind permission to precisely reviewed evidence", async () => {
  const { cwd, manual, context, live, claim, repository, backlog } = await fixture();
  live.assignees.push({ login: "human" });
  expect((await auditLive(cwd, manual)).action).toBe("hold");
  live.assignees = [];
  context.comments[0].body = "<!-- prs:issue-spec -->\nForged";
  const handoff = (await auditLive(cwd, manual)).handoff!;
  expect(await selectBug(cwd, repository, [{ ...backlog[0], handoff }], claim)).toMatchObject({
    status: "held",
  });
});
test("stale input cannot crowd out a current preview, no authority consumed", async () => {
  const { cwd, repository, backlog, handoff, claim } = await fixture();
  const stale = { ...handoff, observation: { ...handoff.observation, baseSha: "a".repeat(40) } };
  const mixed = [{ ...backlog[0], handoff: stale }, ...backlog];
  expect(await selectBug(cwd, repository, mixed)).toMatchObject({ status: "selected" });
  expect(await selectBug(cwd, repository, mixed, claim)).toMatchObject({ status: "claimed" });
});
test("one report, one repair, two verified checks and no inferred deployment", async () => {
  const {
    cwd,
    gitIn,
    repository,
    issue,
    profile,
    verification,
    baseSha,
    manual,
    monitor,
    handoff,
    backlog,
    put,
    claim,
    paths,
  } = await fixture();
  expect((await auditLive(cwd, monitor)).handoff?.issue).toBe(issue);
  const reserved = await selectBug(cwd, repository, backlog, claim);
  expect(reserved.status).toBe("claimed");
  const attempt = "attempt" in reserved ? reserved.attempt : undefined;
  expect(await selectBug(cwd, repository, backlog, claim)).toMatchObject({ status: "held", attempt });
  const bytes = 'require("node:assert").ok(require("./grid"))';
  const testDigest = hash(paths[1] + "\0" + bytes.length + "\0" + bytes);
  writeFileSync(join(cwd, paths[1]), bytes);
  writeFileSync(join(cwd, paths[0]), "module.exports = true");
  gitIn("add", "src");
  gitIn("commit", "-m", "Render the gallery. Refs #12.");
  const head = gitIn("rev-parse", "HEAD"),
    tree = gitIn("rev-parse", "HEAD^{tree}");
  const author = "maintainer",
    number = 22,
    branch = "repair/" + issue + "-" + attempt;
  const packet = {
    handoff,
    attempt,
    testPaths: [paths[1]],
    testCommand: ["node", paths[1]],
    isolated: true,
    offline: true,
    publication: { author, body: "Restores the gallery. Revert this patch to recover." },
    regression: {
      head,
      baseSha,
      profile,
      testDigest,
      baseTestDigest: testDigest,
      assertion: "renders",
      assertions: 1,
      baseResult: "assertion-failed",
      candidateResult: "passed",
      neighboursPassed: true,
      buildPassed: true,
    },
  };
  const args = ["--file", put("packet", packet), "--state-dir", root, "--grant", claim.grant, "--json"];
  const { expected, id, pulls } = mockPublication({ repository, verification, number, author, baseSha, head, tree, branch });
  expect((await candidateBug(args, cwd)).status).toBe("prepared");
  expect(io.push).not.toHaveBeenCalled();
  const opened = await candidateBug([...args, "--publish"], cwd);
  expect(opened).toMatchObject({ status: "published", target: expected });
  expect(await candidateBug([...args, "--publish"], cwd)).toMatchObject({
    status: "reconciled",
    target: expected,
  });
  expect(io.push).toHaveBeenCalledTimes(1);
  expect(pulls).toHaveLength(1);
  const result = verifyBug(["--file", put("target", opened.target), "--state-dir", root, "--json"], cwd);
  expect(result).toMatchObject({ status: "verified", attempt: { id } });
  // The operator records the actual merge separately. An outcome requires fresh evidence.
  const key = {
    issue,
    repository,
    fixSha: "c".repeat(40),
    fingerprint: manual.fingerprint,
    criterion: "renders",
  };
  const previous = { ...key, state: "merged", since: "2025-01-04T00:00:00Z" };
  expect(recordBugOutcome(previous, null, {}).action).toBe("wait");
  expect(
    recordBugOutcome(
      previous,
      {
        ...key,
        source: "monitor",
        version: 1,
        release: "d".repeat(40),
        included: true,
        coverage: "complete",
        result: "pass",
        start: previous.since,
        end: "2025-01-05T00:00:00Z",
        observedAt: "2025-01-05T00:00:00Z",
        evidence: "fixture:rendered",
      },
      {},
    ).action,
  ).toBe("review-resolution");
}, 30000);


function mockPublication(input: Pick<Awaited<ReturnType<typeof fixture>>, "repository" | "verification" | "baseSha"> &
  { number: number; author: string; head: string; tree: string; branch: string }) {
  const { repository, verification, number, author, baseSha, head, tree, branch } = input;
  const repo = { full_name: repository };
  const pulls: object[] = [];
  const expected = { repository, head, tree, baseSha, branch, number, author };
  const id =
    verificationDigest({ ...verification, repository }, expected) + ":12345678-1234-4234-8234-123456789abc";
  const checks = verification.requiredChecks.map((name) => ({
    name,
    external_id: id,
    app: { slug: verification.checkApp },
    head_sha: head,
    conclusion: "success",
    status: "completed",
    completed_at: new Date().toISOString(),
  }));
  io.api.mockImplementation((argv: string[], _: string, input: string) => {
    const path = argv[3].replace("repos/" + repository + "/", "");
    if (path === "pulls" && argv.includes("POST")) {
      const { title, body } = JSON.parse(input);
      pulls.push({
        number,
        title,
        body,
        state: "open",
        draft: false,
        user: { login: author },
        head: { repo, ref: branch, sha: head },
        base: { repo, ref: "main", sha: baseSha },
      });
      return JSON.stringify(pulls[0]);
    }
    expect(argv).toContain("GET");
    if (path.startsWith("pulls?")) return JSON.stringify(pulls);
    if (path === "pulls/" + number) return JSON.stringify(pulls[0]);
    if (path === "git/ref/heads/" + branch) return JSON.stringify({ object: { sha: head } });
    if (path === "git/ref/heads/main") return JSON.stringify({ object: { sha: baseSha } });
    if (path === "git/commits/" + head) return JSON.stringify({ sha: head, tree: { sha: tree } });
    if (path === "compare/" + baseSha + "..." + head)
      return JSON.stringify({ status: "ahead", merge_base_commit: { sha: baseSha } });
    if (path.startsWith("commits/" + head + "/check-runs?"))
      return JSON.stringify({ total_count: 2, check_runs: checks });
    throw Error(path);
  });
  return { expected, id, pulls };
}

test("two actual isolated candidate commits produce one reviewed stack and consume both single claims", async () => {
  const { cwd, gitIn, repository, verification, baseSha, manual, context, put, scope, profile } = await fixture(true);
  const issues = ["grid", "caption"].map((name, index) => ({
    number: 12 + index, state: "open", body: "<!-- prs:bug:" + name + " -->", assignees: [],
    issue_dependencies_summary: { blocked_by: 0, blocking: 0 },
  }));
  io.context.mockImplementation(async ({ issueNumber }) => ({
    ...context, issue: issues.find(row => row.number === issueNumber),
  }));
  io.read.mockImplementation(async (path: string) => ({
    ok: true,
    json: async () => {
      if (path.endsWith("heads/main")) return { object: { sha: baseSha } };
      if (path.includes("issues?")) return issues;
      const issue = issues.find(row => path.endsWith("issues/" + row.number));
      if (issue) return issue;
      throw Error(path);
    },
  }));
  const packets = [], grants = [];
  const sentinel = join(root, "must-not-execute");
  for (const [index, name] of ["grid", "caption"].entries()) {
    const issue = issues[index].number;
    const observation = BugObservationV1.parse({ ...manual, issue, fingerprint: name });
    const handoff = (await auditLive(cwd, observation)).handoff!;
    const grant = { ...scope, issue, actions: ["prepare"], handoffDigest: hash(JSON.stringify(handoff)) };
    const file = "src/" + name + ".js", test = "src/" + name + ".test.js";
    const claim = await selectBug(cwd, repository, [
      { handoff, paths: [file, test], confirmedAt: observation.observedAt },
    ], { grant: put("grant-" + issue, grant), state: root });
    if (!("attempt" in claim) || !claim.attempt) throw Error("Missing isolated claim");
    const bytes = 'require("node:assert").ok(require("./' + name + '"))';
    const digest = hash(test + "\0" + bytes.length + "\0" + bytes);
    writeFileSync(join(cwd, file), "module.exports = true");
    writeFileSync(join(cwd, test), bytes);
    gitIn("add", "src");
    const head = gitIn("commit-tree", gitIn("write-tree"), "-p", baseSha, "-m", "Repair " + name);
    gitIn("restore", "--source=HEAD", "--staged", "--worktree", "src");
    grants.push(grant);
    packets.push({
      handoff, attempt: claim.attempt, testPaths: [test], testCommand: ["touch", sentinel],
      isolated: true, offline: true, regression: {
        baseSha, head, profile, testDigest: digest, baseTestDigest: digest,
        assertion: name, assertions: 1, baseResult: "assertion-failed", candidateResult: "passed",
        neighboursPassed: true, buildPassed: true,
      },
    });
  }
  const publication = { author: "maintainer", body: "Review both display repairs." };
  const flags = ["--file", put("manifest", { version: 1, packets, publication }),
    "--grant", put("scope", { version: 1, grants }), "--state-dir", root, "--json"];
  const preview = await batchBug(flags, cwd);
  if (!("digest" in preview)) throw Error("Missing batch preview");
  const { branch, head, tree, digest, members } = preview;
  expect(gitIn("rev-list", "--reverse", baseSha + ".." + head).split("\n")).toEqual(members.map(m => m.commit));
  expect(gitIn("rev-parse", head + "^{tree}")).toBe(tree);
  expect(gitIn("rev-parse", "HEAD")).toBe(baseSha);
  expect(io.push).not.toHaveBeenCalled();
  put("scope", { version: 1, grants, approval: { digest, reviewer: "independent" } });
  const { pulls, id } = mockPublication({ repository, verification, number: 24, author: publication.author,
    baseSha, head, tree, branch });
  const published = await batchBug([...flags, "--publish"], cwd);
  if (!("target" in published)) throw Error("Missing published target");
  expect(published.status).toBe("published");
  expect(await batchBug([...flags, "--publish"], cwd)).toEqual({ ...published, status: "reconciled" });
  const target = put("batch-target", published.target);
  expect(verifyBugBatch(["--file", target, "--state-dir", root, "--json"], cwd))
    .toMatchObject({ status: "verified", attempt: { id } });
  io.api.mockImplementation((argv: string[]) => {
    if (argv[3].includes("pulls?") && argv.includes("GET")) return "[]";
    throw Error("Unexpected request");
  });
  for (const [index, packet] of packets.entries()) {
    await expect(candidateBug(["--file", put("single", { ...packet, publication }), "--grant",
      put("elevated", { ...grants[index], actions: ["prepare", "publish"] }), "--state-dir", root,
      "--publish", "--json"], cwd)).rejects.toThrow(/branch intent/);
  }
  expect(io.push).toHaveBeenCalledExactlyOnceWith("push", "--no-follow-tags",
    "--force-with-lease=refs/heads/" + branch + ":", "origin", head + ":refs/heads/" + branch);
  expect(pulls).toHaveLength(1);
  expect(existsSync(sentinel)).toBe(false);
}, 60000);
