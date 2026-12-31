import { generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { runUpdateLifecycle } from "./update-lifecycle";
import { hash } from "./update-lifecycle-plan";
import { buildEvidence } from "./update-evidence";
import { generateTree } from "./update-lifecycle-edits";
import { githubProvider, verifyIssues } from "./update-lifecycle-github";

const gh = vi.hoisted(() => vi.fn());
vi.mock("./github-client", () => ({ createGitHubClient: () => ({ run: gh }) }));
const now = "2026-11-27T12:10:00Z",
  repository = "example/commerce";
let tmp: string, cwd: string;
beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(now));
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "prs-lifecycle-")));
  cwd = join(tmp, "repo");
  mkdirSync(cwd);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  gh.mockReset();
  rmSync(tmp, { recursive: true, force: true });
});

function securityLock(version: string) {
  return { packages: { "": {}, "node_modules/example-dependency": {
    version, dev: true, resolved: "https://registry.npmjs.org/example-dependency/-/example-dependency-" + version + ".tgz",
    integrity: "sha512-" + Buffer.alloc(64, version === "1.0.0" ? 1 : 2).toString("base64"),
  } } };
}

function fixture(extra = false, reviewers = ["alice"], image = false, security = false) {
  const signer = security && generateKeyPairSync("ed25519");
  const proposal = JSON.parse(readFileSync("docs/examples/update-handoff.json", "utf8"));
  const report = JSON.parse(readFileSync("docs/examples/update-coverage.json", "utf8"));
  const policy = {
    version: 1,
    ...(signer && { securityPublicKey: signer.publicKey.export({ format: "pem", type: "spki" }).toString() }),
    repository,
    enabled: true,
    autoMerge: true,
    branch: "maintenance/daily",
    owner: "web",
    releasePath: "site",
    requiredChecks: ["security", "remote-verification"],
    checkApp: "example-ci",
    verificationWorker: "example/worker@sha256:" + "d".repeat(64),
    verificationPolicy: "e".repeat(64),
    reviewers,
    maxAgeSeconds: 86400,
    automaticUpdates: { patch: true, minor: true, major: false },
    exceptions: {},
  };
  const components = [
    { type: "composer", owner: "web", path: "composer.lock", manifest: "composer.json" },
    { type: "npm", owner: "web", path: "assets/package-lock.json", manifest: "assets/package.json" },
  ];
  if (extra)
    components.push({
      type: "npm",
      owner: "web",
      path: "tools/package-lock.json",
      manifest: "tools/package.json",
    });
  const files: Record<string, object> = {
    ".prs/update-policy.json": policy,
    ".prs/inventory.lock.json": { version: 1, components },
    "composer.json": {},
    "composer.lock": { packages: [{ name: "drupal/graphql_core_schema", version: "1.0.29" }] },
    "assets/package.json": {},
    "assets/package-lock.json": { packages: { "": {}, "node_modules/example-dependency": { version: "1.0.0", dev: true } } },
  };
  if (security) files["assets/package-lock.json"] = securityLock("1.0.0");
  if (extra) {
    files["tools/package.json"] = {};
    files["tools/package-lock.json"] = {};
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/" + repository + ".git");
  const stream = [
    "commit refs/heads/main",
    "committer Test <test@example.com> 1710000000 +0000",
    "data 4",
    "test",
  ];
  if (image) {
    const yaml = "services:\n  search:\n    image: example/search:1.0.0\n";
    stream.push("M 100644 inline tests/fixtures/search/compose.yml", "data " + Buffer.byteLength(yaml), yaml);
  }
  for (const [path, contents] of Object.entries(files)) {
    const bytes = JSON.stringify(contents);
    stream.push("M 100644 inline " + path, "data " + Buffer.byteLength(bytes), bytes);
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd, input: stream.join("\n") + "\n\ndone\n" });
  const baseSha = git("rev-parse", "HEAD");
  report.baseline.revision = proposal.baseSha = baseSha;
  for (const observation of report.observations) observation.revision = baseSha;
  if (signer) {
    const [routine, fix] = proposal.updates;
    fix.risk = "security";
    const candidate = JSON.stringify(securityLock("1.0.1"));
    report.lockfiles[1].proof = { baseSha256: hash(JSON.stringify(files[fix.path])), candidateSha256: hash(candidate), solverVersion: "11.21.3" };
    const advisory = report.observations[3];
    advisory.security = [{
      package: fix.package, manifest: "assets/package.json", source: advisory.sources[0], id: "CVE-2026-1234", severity: "High",
      affectedFrom: "1.0.0", fixedFrom: "1.0.1", fixedUntil: "2.0.0", scanSha256: "c".repeat(64),
      occurrences: [
        { path: "node_modules/example-dependency", role: "development", installed: "1.0.0", candidate: "1.0.1" },
        { path: "dist/app.js", role: "bundled", installed: "1.0.0", candidate: "1.0.1" },
      ],
    }];
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: candidate, encoding: "utf8" }).trim();
    git("read-tree", "HEAD");
    git("update-index", "--cacheinfo", "100644", blob, fix.path);
    const tree = git("write-tree");
    const signBatch = (keys: string[]) => {
      proposal.coverageSha256 = hash(JSON.stringify(report));
      proposal.securityBatch = { tree, policySha256: hash(JSON.stringify(policy)), issueKeys: keys.sort() };
      proposal.securityBatch.signature = sign(null, Buffer.from(JSON.stringify(proposal)), signer.privateKey).toString("base64");
    };
    signBatch([routine.issueKey, fix.issueKey]);
    writeFileSync(join(cwd, "first.json"), JSON.stringify(proposal));
    writeFileSync(join(cwd, "first-coverage.json"), JSON.stringify(report));
    routine.exclusions = ["missing-lock-proof"];
    signBatch([fix.issueKey]);
  }
  const coverage = Buffer.from(JSON.stringify(report));
  proposal.coverageSha256 = hash(coverage);
  const handoff = Buffer.from(JSON.stringify(proposal));
  writeFileSync(join(cwd, "handoff.json"), handoff);
  writeFileSync(join(cwd, "coverage.json"), coverage);
  mkdirSync(join(cwd, ".prs"));
  writeFileSync(
    join(cwd, ".prs/update-policy.json"),
    JSON.stringify({ ...policy, enabled: false, automaticUpdates: {} }),
  );
  const args = ["--file", "handoff.json", "--coverage", "coverage.json", "--json"];
  const body = proposal.updates.map((u: any) => "<!-- prs:update-audit:" + u.issueKey + " -->").join("\n");
  const comments = [
    "<!-- prs:issue-spec -->",
    "<!-- prs:issue-plan -->",
    buildEvidence(body, handoff, coverage, repository, baseSha).body,
  ].map((body) => ({ body }));
  const plan = {
    protectedPackages: [],
    policy,
    baseSha,
    updates: proposal.updates,
    held: [],
    coverageSha256: hash(coverage),
    handoffSha256: hash(handoff),
  };
  return { plan, args, coverage, handoff, comments, body, baseSha };
}

it("reads policy and inventory from the audited commit, holds a missing lock and never writes in preview", () => {
  const { args } = fixture(true);
  expect(runUpdateLifecycle(args, cwd)).toMatchObject({
    status: "preview",
    updates: [],
    held: [{ reasons: ["incomplete-inventory"] }, { reasons: ["incomplete-inventory"] }],
  });
  expect(() => runUpdateLifecycle([...args, "--verify", "--merge"], cwd)).toThrow();
  expect(() => runUpdateLifecycle([...args, "--prepare", "--state-dir", "local-state"], cwd)).toThrow(/outside/);
  expect(gh).not.toHaveBeenCalled();
});
it("refuses an arbitrary review target or a held proposal in the edited lock before contacting GitHub", () => {
  const { args, handoff } = fixture();
  const review = [...args, "--state-dir", join(tmp, "state"), "--review"];
  vi.stubEnv("PRS_REVIEW_TOKEN", "ghs_fake");
  vi.stubEnv("PRS_REVIEW_REPOSITORY", repository);
  vi.stubEnv("PRS_REVIEW_LOGIN", "reviewer[bot]");
  expect(() => runUpdateLifecycle([...review, "--pr", "99"], cwd)).toThrow();
  expect(process.env.PRS_REVIEW_TOKEN).toBeUndefined();
  expect(() => runUpdateLifecycle([...review, "--merge"], cwd)).toThrow();
  const proposal = JSON.parse(handoff.toString());
  proposal.updates.push({
    ...proposal.updates[0], package: "drupal/held", issueKey: "composer:drupal/held:1",
  });
  writeFileSync(join(cwd, "handoff.json"), JSON.stringify(proposal));
  expect(() => runUpdateLifecycle(review, cwd)).toThrow(/held update/);
  expect(gh).not.toHaveBeenCalled();
});
it("matches one issue for a grouped update and detects missing or tampered evidence before edits", () => {
  const { plan, coverage, handoff, comments, body } = fixture();
  const issues = [{ number: 4, body }];
  const verify = () =>
    verifyIssues(plan, handoff, coverage, (path) => (path.startsWith("issues?") ? issues : comments));
  expect(verify()).toEqual([4]);
  issues.push({ number: 5, body });
  expect(verify).toThrow(/conflicting/);
  issues.pop();
  comments[2].body += " extra";
  expect(verify).toThrow(/changed/);
  comments.pop();
  expect(verify).toThrow(/Missing/);
});
it.each([
  { reviewers: ["alice", "bob"] },
  { reviewers: ["alice", "reviewer[bot]", "bob"] },
])("requests only human reviewers from GitHub for $reviewers", ({ reviewers }) => {
  const { plan, handoff, coverage, baseSha } = fixture(false, reviewers);
  const provider = githubProvider(cwd, tmp, plan, handoff, coverage, () => {});
  gh.mockReturnValueOnce(JSON.stringify({ object: { sha: baseSha } })).mockReturnValueOnce("{}");
  provider.requestReview({
    repository, baseSha, head: "a".repeat(40), tree: "b".repeat(40), branch: "maintenance/daily",
    number: 10, author: "robot",
  }, reviewers);
  expect(gh.mock.calls[1][0]).toContain("repos/example/commerce/pulls/10/requested_reviewers");
  expect(JSON.parse(gh.mock.calls[1][2])).toEqual({ reviewers: ["alice", "bob"] });
});
it.each([false, true])("reproduces, approves and merges once with a simulated forge (security %s)", async security => {
  const { plan, args, comments, body, baseSha } = fixture(false, ["reviewer[bot]"], true, security);
  const preview = runUpdateLifecycle(args, cwd) as any;
  expect(preview).toMatchObject({ status: "preview", updates: security ? [plan.updates[1]] : plan.updates });
  vi.stubEnv("PATH", tmp + ":" + process.env.PATH);
  vi.stubEnv("GH_TOKEN", "must-not-be-inherited");
  const bin = "#!" + process.execPath + "\nconst fs = require('fs'); if(process.env.GH_TOKEN || process.env.PRS_REVIEW_TOKEN) process.exit(1);\n";
  writeFileSync(
    join(tmp, "composer"),
    bin +
      "const f='composer.lock', lock=JSON.parse(fs.readFileSync(f));lock.packages[0].version='1.0.30';fs.writeFileSync(f,JSON.stringify(lock));",
    { mode: 0o700 },
  );
  writeFileSync(
    join(tmp, "npm"),
    bin +
      `const assert = require("node:assert/strict");
      const args = process.argv.slice(2);
      const file = "package-lock.json", lock = JSON.parse(fs.readFileSync(file));
      const item = lock.packages["node_modules/example-dependency"];
      const flags = ["--ignore-scripts", "--no-fund", "--no-audit"];
      if (args.includes("example-dependency@1.0.1")) {
        assert.deepEqual(args, ["install", "--package-lock-only", ...flags, "example-dependency@1.0.1"]);
        item.version = "1.0.1";
        delete item.dev;
        lock.packages[""] = {dependencies: {"example-dependency": "^1.0.1"}};
        fs.writeFileSync("package.json", JSON.stringify(lock.packages[""]));
      } else {
        assert.deepEqual(lock.packages[""], {});
        assert.equal(fs.readFileSync("package.json", "utf8"), "{}");
        if (args[0] === "ci") {
          assert.deepEqual(args, ["ci", "--dry-run", ...flags]);
          assert.equal(item.dev, true);
          process.exit(0);
        }
        assert.deepEqual(args, ["install", "--package-lock-only", ...flags]);
        assert.equal(item.dev, undefined);
        item.dev = true;
      }
      fs.writeFileSync(file, JSON.stringify(lock));`,
    { mode: 0o700 },
  );
  if (security) {
    writeFileSync(join(tmp, "npm"), bin +
      'if(process.argv.includes("--version")) console.log("11.21.3"); else fs.writeFileSync("package-lock.json", ' +
      JSON.stringify(JSON.stringify(securityLock("1.0.1"))) + ');', { mode: 0o700 });
    const first = runUpdateLifecycle(["--file", "first.json", "--coverage", "first-coverage.json", "--qualify"], cwd);
    expect(first).toMatchObject({ requiresFreshEvidence: true, updates: [{ risk: "security" }], held: [{ reasons: ["missing-lock-proof"] }] });
    const final = runUpdateLifecycle([...args, "--qualify"], cwd);
    expect(final).toMatchObject({tree: JSON.parse(readFileSync(join(cwd, "handoff.json"), "utf8")).securityBatch.tree,
      updates: [{ risk: "security" }], held: [{ reasons: ["excluded"] }]});
  }
  const { tree, files } = generateTree(cwd, tmp, { ...plan, updates: preview.updates });
  expect(tree).toMatch(/^[a-f0-9]{40}$/);
  expect(files.map((f) => f.path)).toEqual(security ? ["assets/package-lock.json"] : ["assets/package-lock.json", "composer.lock"]);
  expect(JSON.parse(files[0].content).packages["node_modules/example-dependency"]).toMatchObject({
    version: "1.0.1", dev: true,
  });
  if (!security) expect(files[1].content).toContain("1.0.30");
  expect(gh).not.toHaveBeenCalled();

  const head = "a".repeat(40),
    merge = "b".repeat(40);
  const branch = plan.policy.branch + "-" + baseSha.slice(0, 12);
  const repo = { full_name: repository };
  const pr = {
    number: 10,
    state: "open",
    merged: false,
    merge_commit_sha: merge,
    mergeable: true,
    mergeable_state: "clean",
    head: { sha: head, repo, ref: branch },
    base: { sha: baseSha, repo, ref: "main" },
    user: { login: "robot" },
  };
  const approval = { id: 123, state: "APPROVED", submitted_at: now, user: { login: "reviewer[bot]" }, commit_id: head };
  const post = vi.fn(async () => Response.json(approval));
  vi.stubGlobal("fetch", post);
  const changes: string[] = [];
  let ref = false,
    opened = false;
  const digest = hash(JSON.stringify({
    baseSha, head, tree,
    worker: plan.policy.verificationWorker,
    policy: plan.policy.verificationPolicy,
    repository,
    issuer: plan.policy.checkApp,
    checks: [...plan.policy.requiredChecks].sort(),
  }));
  const checks = plan.policy.requiredChecks.map((name) => ({
    name,
    head_sha: head,
    external_id: digest + ":12345678-1234-4234-8234-123456789abc",
    status: "completed",
    app: { slug: plan.policy.checkApp },
    conclusion: "success",
    completed_at: now,
  }));
  gh.mockImplementation((argv: string[], _error: string, input?: string) => {
    expect(process.env.PRS_REVIEW_TOKEN).toBeUndefined();
    const endpoint = (argv[3] ?? argv[1]).replace("repos/" + repository + "/", "").split("?")[0];
    const data = input && JSON.parse(input);
    if (data) changes.push(endpoint);
    const json = JSON.stringify;
    switch (endpoint) {
      case "user":
        return json({ login: "robot", id: 1 });
      case "git/ref/heads/main":
        return json({ object: { sha: pr.merged ? merge : baseSha } });
      case "issues":
        return json([[{ number: 4, body }]]);
      case "issues/4/comments":
        return json([comments]);
      case "git/commits/" + baseSha:
        return json({ tree: { sha: "c".repeat(40) } });
      case "git/trees":
        expect(data.tree).toEqual(files);
        return json({ sha: tree });
      case "git/commits":
      case "git/commits/" + head:
      case "git/commits/" + "d".repeat(40):
        return json({ sha: pr.head.sha, tree: { sha: tree }, parents: [{ sha: baseSha }] });
      case "git/matching-refs/heads/" + branch:
        return json(ref ? [{ ref: "refs/heads/" + branch, object: { sha: head } }] : []);
      case "git/refs":
        ref = true;
        return json({});
      case "pulls":
        if (data) {
          opened = true;
          return json(pr);
        }
        return json(argv[3].includes("state=closed") ? [] : [opened ? [pr] : []]);
      case "pulls/10":
        return json(pr);
      case "dispatches":
        expect(data).toEqual({
          event_type: "prs-update-verification",
          client_payload: {
            version: 1,
            repository,
            number: 10,
            baseSha,
            head,
            tree,
            checks: plan.policy.requiredChecks,
          },
        });
        return "";
      case "commits/" + head + "/check-runs":
        return json({ total_count: checks.length, check_runs: checks });
      case "pulls/10/reviews":
        return json([post.mock.calls.length ? [approval] : []]);
      case "branches/main/protection/required_status_checks":
        return json({ strict: true, contexts: plan.policy.requiredChecks });
      case "graphql":
        return json({
          data: {
            repository: {
              pullRequest: {
                closingIssuesReferences: { totalCount: 0 },
                reviewDecision: null,
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [],
                },
              },
            },
          },
        });
      case "pulls/10/merge":
        expect(data).toEqual({ sha: head, merge_method: "merge" });
        pr.state = "closed";
        pr.merged = true;
        return json({ merged: true });
      case "git/commits/" + merge:
        return json({ sha: merge, tree: { sha: tree }, parents: [{ sha: baseSha }, { sha: head }] });
      default:
        throw Error("Unexpected provider operation " + endpoint);
    }
  });
  for (const mode of ["prepare", "verify", "review", "merge"]) {
    for (let run = 0; run < 2; ++run) {
      if (security && mode === "review" && run === 0) {
        const reviewArgs = [...args, "--state-dir", join(tmp, "state"), "--review"];
        const auth = { token: "ghs_fixture", repository, login: approval.user.login };
        const original = checks[0].external_id;
        checks[0].external_id = original.replace(/c$/, "d");
        expect(() => runUpdateLifecycle(reviewArgs, cwd, auth)).toThrow(/Mixed verification attempts/);
        checks[0].external_id = original;
        pr.head.sha = "d".repeat(40);
        expect(() => runUpdateLifecycle(reviewArgs, cwd, auth)).toThrow(/Pull request changed/);
        pr.head.sha = head;
        expect(post).not.toHaveBeenCalled();
      }
      if (mode === "review") {
        vi.stubEnv("PRS_REVIEW_TOKEN", "ghs_fixture");
        vi.stubEnv("PRS_REVIEW_LOGIN", approval.user.login);
        vi.stubEnv("PRS_REVIEW_REPOSITORY", repository);
      }
      const result = await runUpdateLifecycle([...args, "--state-dir", join(tmp, "state"), "--" + mode], cwd);
      if (security && mode === "merge") expect(result).toMatchObject({
        deployed: false, security: [{id: "CVE-2026-1234", severity: "High", detectedAt: "2026-11-27T12:03:00Z",
          prSeconds: 420, approvalSeconds: 420, mergeSeconds: 420}],
      });
      expect(result).toMatchObject({ status: mode === "verify" ? "requested" : mode === "review" ? "reviewed" : mode + "d" });
    }
  }
  expect(post).toHaveBeenCalledOnce();
  expect(changes.filter((path) => path !== "graphql")).toEqual([
    "git/trees",
    "git/commits",
    "git/refs",
    "pulls",
    "dispatches",
    "pulls/10/merge",
  ]);
}, 45000);

it("qualifies without publishing and never combines qualification with mutation", () => {
  const {args} = fixture(true);
  expect(runUpdateLifecycle([...args, "--qualify"], cwd)).toMatchObject({status:"qualification", updates:[], tree:null});
  expect(() => runUpdateLifecycle([...args, "--qualify", "--prepare", "--state-dir", tmp], cwd)).toThrow();
  expect(gh).not.toHaveBeenCalled();
});

it("holds a signed handoff if the advisory scan is replaced and the receipt digest recomputed", () => {
  const { args, handoff, coverage } = fixture(false, ["reviewer[bot]"], false, true);
  const report = JSON.parse(coverage.toString()), input = JSON.parse(handoff.toString());
  report.observations[3].security[0].occurrences.pop();
  const replaced = JSON.stringify(report);
  input.coverageSha256 = hash(replaced);
  writeFileSync(join(cwd, "handoff.json"), JSON.stringify(input));
  writeFileSync(join(cwd, "coverage.json"), replaced);
  expect(runUpdateLifecycle(args, cwd)).toMatchObject({updates: [], requiresFreshEvidence: true,
    held: expect.arrayContaining([expect.objectContaining({ reasons: ["untrusted-security-batch"] })])});
  expect(() => runUpdateLifecycle([...args, "--prepare", "--state-dir", join(tmp, "state")], cwd)).toThrow(/fresh signed/);
  expect(gh).not.toHaveBeenCalled();
});

it("requires a fresh batch before preparing an unqualified routine neighbour", () => {
  fixture(false, ["reviewer[bot]"], false, true);
  const args = ["--file", "first.json", "--coverage", "first-coverage.json"];
  expect(() => runUpdateLifecycle([...args, "--prepare", "--state-dir", join(tmp, "state")], cwd)).toThrow(/fresh signed/);
  expect(gh).not.toHaveBeenCalled();
});
