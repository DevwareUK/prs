import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { BugHandoffV1, type BugObservation } from "@prs/contracts";
import { claimBug, writeIntent } from "./bug-journal";
import { policyDay } from "./bug-policy";
import { hash } from "./update-lifecycle-plan";
import { composeRepairs, type CandidatePacket, type RepairGrant } from "./bug-composition";

const audit = vi.hoisted(() => vi.fn());
vi.mock("./bug-audit", () => ({ auditLive: audit }));
const roots: string[] = [];
afterEach(() => {
  audit.mockReset();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(dailyLimit = 3) {
  const state = mkdtempSync(join(realpathSync(tmpdir()), "compose-"));
  roots.push(state);
  const cwd = join(state, "repo");
  mkdirSync(join(cwd, ".prs"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.com", "-c", "commit.gpgSign=false", ...args],
    { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const repository = "org/shop";
  git("remote", "add", "origin", "https://github.com/org/shop.git");
  const policy = {
    version: 1, repository, enabled: true, dailyLimit, timeZone: "UTC",
    areas: { ui: { risk: "low", paths: ["ui/**"], profile: "unit" } },
    deniedPaths: ["ui/secrets/**"], reviewers: [],
  };
  writeFileSync(join(cwd, ".prs/bug-policy.json"), JSON.stringify(policy));
  mkdirSync(join(cwd, "ui"));
  writeFileSync(join(cwd, "ui/a.ts"), "old");
  writeFileSync(join(cwd, "ui/b.ts"), "neighbour");
  git("add", ".");
  git("commit", "-qm", "Trusted base");
  const baseSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", baseSha);
  const packets: CandidatePacket[] = [], grants: RepairGrant[] = [];
  const sentinel = join(state, "executed");
  const day = policyDay(new Date(), "UTC");
  function add(name: string, opts: { path?: string; message?: string; neighbour?: string; executable?: boolean } = {}) {
    const issue = packets.length + 1;
    const path = opts.path ?? "ui/" + name + ".ts";
    const testPath = "ui/" + name + ".test.ts";
    const testPaths = [testPath, ...(opts.neighbour ? [opts.neighbour] : [])];
    writeFileSync(join(cwd, testPath), "test " + name + " Å");
    writeFileSync(join(cwd, path), "new " + name);
    git("add", ".");
    if (opts.executable) git("update-index", "--chmod=+x", path);
    const head = git("commit-tree", git("write-tree"), "-p", baseSha, "-m", opts.message ?? "Repair " + name);
    git("restore", "--source=HEAD", "--staged", "--worktree", ".");
    const digest = createHash("sha256");
    for (const file of testPaths) {
      const bytes = Buffer.from(git("show", head + ":" + file));
      digest.update(file + "\0" + bytes.length + "\0").update(bytes);
    }
    const testDigest = digest.digest("hex");
    const observation: BugObservation = {
      version: 1, repository, baseSha, issue, area: "ui", source: "github", severity: "low",
      observedAt: new Date().toISOString(), fingerprint: name, evidence: ["fixture:" + name],
    };
    const handoff = BugHandoffV1.parse({
      version: 1, issue, observation, specDigest: hash("spec"), planDigest: hash("plan"),
      evidenceDigest: hash(JSON.stringify(observation)),
    });
    const binding = hash(JSON.stringify(handoff));
    const claim = claimBug(cwd, state, { repository, day, issue, fingerprint: name, binding, dailyLimit });
    if (!claim.attempt || claim.status !== "claimed") throw Error("Claim fixture unavailable");
    packets.push({
      handoff, attempt: claim.attempt, testCommand: ["touch", sentinel], testPaths,
      offline: true, isolated: true,
      regression: {
        baseSha, head, profile: "unit", testDigest, baseTestDigest: testDigest, assertion: name,
        baseResult: "assertion-failed", candidateResult: "passed", assertions: 1,
        neighboursPassed: true, buildPassed: true,
      },
    });
    grants.push({ repository, issue, baseSha, handoffDigest: binding, day, actions: ["prepare"], caseReviewed: false });
  }
  audit.mockImplementation(async (_cwd: string, o: BugObservation) => ({
    action: "reuse", handoff: packets.find(p => p.handoff.issue === o.issue)?.handoff,
  }));
  const compose = (p = packets, g = grants) => composeRepairs(cwd, state, p, g);
  const resolve = () => writeIntent(cwd, state,
    "repair." + hash(repository) + "." + packets[0].attempt + ".claim.resolved", { attempt: packets[0].attempt });
  return { cwd, state, git, packets, grants, sentinel, baseSha, add, compose, resolve };
}

test("each linear commit has exactly its standalone delta, with no checkout, execution or ref changes", async () => {
  const { add, compose, git, packets, grants, baseSha, sentinel } = fixture();
  const delta = (base: string, head: string) =>
    git("diff", "--no-renames", "--raw", "--no-abbrev", base, head);
  const previews = [];
  for (const name of ["a", "b", "c"]) {
    add(name);
    const result = await compose();
    previews.push(result.digest);
    let parent = baseSha;
    for (const [index, member] of result.members.entries()) {
      const original = packets[index].regression.head;
      expect(git("show", "-s", "--format=%P", member.commit)).toBe(parent);
      expect(git("show", "-s", "--format=%B", member.commit)).toContain("Refs #" + member.issue);
      expect(delta(parent, member.commit)).toBe(delta(baseSha, original));
      expect(member.head).toBe(original);
      parent = member.commit;
    }
    expect(result.head).toBe(parent);
    expect(result.tree).toBe(git("rev-parse", parent + "^{tree}"));
    expect(git("rev-list", "--count", baseSha + ".." + parent)).toBe(String(packets.length));
    expect(git("diff", "--name-only", baseSha, parent).split("\n")).toHaveLength(2 * packets.length);
  }
  expect(new Set(previews).size).toBe(3);
  expect((await compose()).digest).toBe(previews[2]);
  expect((await compose([...packets].reverse(), [...grants].reverse())).digest).not.toBe(previews[2]);
  packets[0].testCommand = ["different"];
  expect((await compose()).digest).not.toBe(previews[2]);
  expect(git("rev-parse", "HEAD")).toBe(baseSha);
  expect(git("status", "--porcelain")).toBe("");
  expect(existsSync(sentinel)).toBe(false);
}, 60000);

test("reject empty, duplicate, excessive or mismatched authorization before returning a preview", async () => {
  const { add, compose, packets, grants } = fixture();
  await expect(compose()).rejects.toThrow();
  add("a");
  await expect(compose(packets, [])).rejects.toThrow();
  await expect(compose(Array(4).fill(packets[0]), Array(4).fill(grants[0]))).rejects.toThrow();
  await expect(compose([...packets, ...packets], [...grants, ...grants])).rejects.toThrow();
  for (const patch of [{ actions: ["prepare", "publish"] }, { caseReviewed: true },
    { handoffDigest: hash("unreviewed") }, { baseSha: "a".repeat(40) }, { day: "2000-01-01" }]) {
    await expect(compose(packets, [{ ...grants[0], ...patch } as RepairGrant])).rejects.toThrow();
  }
  add("b");
  await expect(compose(packets, [...grants].reverse())).rejects.toThrow();
}, 30000);

test.each([
  ["same path", { path: "ui/a.ts" }],
  ["case alias", { path: "ui/A.ts" }],
  ["changed neighbour", { path: "ui/b.ts" }],
  ["closing reference", { message: "Resolves: org/shop#2" }],
  ["mode", { executable: true }],
] as const)("reject %s even with separate reviewed claims", async (_, options) => {
  const { add, compose } = fixture();
  add("a", { neighbour: "ui/b.ts" });
  add("c", options);
  await expect(compose()).rejects.toThrow();
}, 30000);

test("recheck issue state and refuse stale claims even when they change during live reads", async () => {
  const { add, compose, resolve, packets } = fixture();
  add("a");
  add("b");
  audit.mockResolvedValueOnce({ action: "hold" });
  await expect(compose()).rejects.toThrow();
  audit.mockImplementationOnce(async () => {
    resolve();
    return { action: "reuse", handoff: packets[0].handoff };
  });
  await expect(compose()).rejects.toThrow();
  await expect(compose()).rejects.toThrow();
}, 30000);

test("reject changed test bytes, non-isolation, mixed ancestry and stale trusted main", async () => {
  const { add, compose, git, packets } = fixture();
  add("a");
  add("b");
  const [a, b] = packets;
  const regression = b.regression;
  for (const patch of [{ offline: false }, { isolated: false }, { dependsOn: [1] },
    { regression: { ...regression, testDigest: hash("lie"), baseTestDigest: hash("lie") } },
    { regression: { ...regression, head: git("commit-tree", regression.head + "^{tree}",
      "-p", a.regression.head, "-m", "Extra commit") } }]) {
    await expect(compose([a, { ...b, ...patch }])).rejects.toThrow();
  }
  git("update-ref", "refs/remotes/origin/main", a.regression.head);
  await expect(compose()).rejects.toThrow();
}, 30000);

test("count every claim for the policy day, including claims outside the proposed batch", async () => {
  const { add, compose, cwd, state, grants } = fixture(1);
  add("a");
  await expect(compose()).resolves.toMatchObject({ day: grants[0].day });
  // Simulate an older worker using a different limit, never authorised by this base.
  claimBug(cwd, state, {
    repository: grants[0].repository, day: grants[0].day, issue: 88,
    fingerprint: "older", binding: hash("other"), dailyLimit: 2,
  });
  await expect(compose()).rejects.toThrow(/claims/);
}, 30000);

test("reject local object replacements that could hide a different commit", async () => {
  const { add, compose, git, packets, baseSha } = fixture();
  add("a");
  git("replace", packets[0].regression.head, baseSha);
  await expect(compose()).rejects.toThrow(/ancestry/);
}, 30000);

test("fresh claims get a new verification head for identical bytes, retries keep that head", async () => {
  const { cwd, state, add, compose, resolve, packets, grants, git } = fixture();
  add("a");
  add("b");
  const first = await compose();
  resolve();
  const { repository, day, issue, handoffDigest } = grants[0];
  const next = claimBug(cwd, state, {
    repository, day, issue, binding: handoffDigest, dailyLimit: 3,
    fingerprint: packets[0].handoff.observation.fingerprint,
  });
  if (next.status !== "claimed" || !next.attempt) throw Error("Could not reclaim the resolved repair");
  packets[0].attempt = next.attempt;
  const fresh = await compose();
  expect(fresh.baseSha).toBe(first.baseSha);
  expect(fresh.tree).toBe(first.tree);
  expect(fresh.head).not.toBe(first.head);
  expect((await compose()).head).toBe(fresh.head);
  for (const { commit, issue } of fresh.members) {
    const message = git("show", "-s", "--format=%B", commit);
    expect(message).toContain("Refs #" + issue);
    for (const packet of packets) expect(message).not.toContain(packet.attempt);
  }
}, 30000);
