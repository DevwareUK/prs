import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { BugHandoffV1 } from "@prs/contracts";
import { candidateBug, prepareBugCandidate, decodeChanges, reconcilePull } from "./bug-candidate";
import { hash } from "./update-lifecycle-plan";
import { policyDay } from "./bug-policy";

const fakes = vi.hoisted(() => ({ api: vi.fn(), audit: vi.fn(), push: vi.fn() }));
vi.mock("./bug-verification", () => ({ bugGitHub: () => fakes.api }));
vi.mock("./bug-audit", () => ({ auditLive: fakes.audit }));
vi.mock("./update-lifecycle-edits", async (load) => {
  const actual = await load<typeof import("./update-lifecycle-edits")>();
  return {
    ...actual,
    git: (cwd: string, ...args: string[]) => {
      if (args[0] === "ls-remote") return "";
      if (args[0] === "push") return fakes.push(...args);
      return actual.git(cwd, ...args);
    },
  };
});
const regression = {
  baseSha: "a".repeat(40),
  head: "b".repeat(40),
  profile: "unit",
  testDigest: "d".repeat(64),
  baseTestDigest: "d".repeat(64),
  assertion: "missing-image",
  baseResult: "assertion-failed",
  candidateResult: "passed",
  assertions: 2,
  neighboursPassed: true,
  buildPassed: true,
};
test("regression must isolate a real failure and preserve tests", () => {
  const validate = (patch: object) =>
    prepareBugCandidate({ ...regression, ...patch }, regression.baseSha, "unit");
  expect(validate({})).toHaveLength(64);
  for (const patch of [
    { baseResult: "passed" },
    { baseResult: "setup" },
    { baseTestDigest: "f".repeat(64) },
    { assertions: 0 },
    { profile: "other" },
    { buildPassed: false },
    { neighboursPassed: false },
    { head: regression.baseSha },
  ])
    expect(() => validate(patch)).toThrow();
});
test("git modes, renames, unusual paths and removed tests fail closed", () => {
  const line = ":100644 100644 aaaaaaa bbbbbbb M\0";
  expect(decodeChanges(line + "a b\0")).toEqual([{ path: "a b", status: "modified" }]);
  for (const prefix of [line.replace("100644", "120000"), line.replace("M", "R"), line.replace("M", "D")])
    expect(() => decodeChanges(prefix + "a\0")).toThrow();
});

const roots: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "repair-packet-"));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".prs"), { recursive: true });
  const run = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  run("init", "-q", "-b", "main");
  run("remote", "add", "origin", "https://github.com/org/shop.git");
  const repository = "org/shop",
    issue = 9,
    attempt = randomUUID(),
    branch = "repair/9-" + attempt;
  const policy = {
    version: 1,
    repository,
    enabled: true,
    dailyLimit: 1,
    timeZone: "UTC",
    areas: {
      display: { profile: "unit", risk: "low", paths: ["display.ts", "display.test.ts", "other.test.ts"] },
    },
    reviewers: [],
    deniedPaths: [],
  };
  writeFileSync(join(cwd, ".prs/bug-policy.json"), JSON.stringify(policy));
  writeFileSync(join(cwd, "display.ts"), "old");
  writeFileSync(join(cwd, "other.test.ts"), "neighbour");
  run("add", ".");
  run("commit", "-qm", "Base");
  const baseSha = run("rev-parse", "HEAD");
  run("update-ref", "refs/remotes/origin/main", baseSha);
  const testPaths = ["display.test.ts", "other.test.ts"];
  const bytes = Buffer.from("assert('Å')\n");
  writeFileSync(join(cwd, testPaths[0]), bytes);
  writeFileSync(join(cwd, "display.ts"), "new");
  run("add", ".");
  run("commit", "-qm", "Repair. Refs #9.");
  const head = run("rev-parse", "HEAD");
  const digest = createHash("sha256")
    .update("display.test.ts\0" + bytes.length + "\0")
    .update(bytes)
    .update("other.test.ts\0" + 9 + "\0neighbour")
    .digest("hex");
  const handoff = BugHandoffV1.parse({
    version: 1,
    issue,
    specDigest: hash("spec"),
    planDigest: hash("plan"),
    evidenceDigest: hash("evidence"),
    observation: {
      version: 1,
      repository,
      baseSha,
      area: "display",
      issue,
      source: "github",
      severity: "low",
      observedAt: new Date().toISOString(),
      fingerprint: "display",
      evidence: ["fixture:display"],
    },
  });
  const binding = hash(JSON.stringify(handoff));
  const packet = {
    handoff,
    attempt,
    regression: { ...regression, baseSha, head, testDigest: digest, baseTestDigest: digest },
    testPaths,
    testCommand: ["npm", "test"],
    isolated: true,
    offline: true,
    publication: {
      author: "alice",
      body: "## Release\nShoppers see the image.\n\n## Recovery\nRevert the commit.",
    },
  };
  const grant = {
    repository,
    issue,
    day: policyDay(new Date(), "UTC"),
    actions: ["prepare", "publish"],
    baseSha,
    caseReviewed: false,
    handoffDigest: binding,
  };
  function write(name: string, value: object) {
    writeFileSync(join(root, name), JSON.stringify(value), { mode: 0o600 });
  }
  write("repair." + hash(repository) + "." + attempt + ".claim", {
    repository,
    issue,
    attempt,
    binding,
    day: grant.day,
    fingerprint: "display",
  });
  write("packet", packet);
  write("grant", grant);
  fakes.audit.mockResolvedValue({ action: "reuse", handoff });
  const repo = { full_name: repository };
  const pull = {
    number: 11,
    state: "open",
    draft: false,
    user: { login: "alice" },
    body: "",
    title: "",
    head: { sha: head, ref: branch, repo },
    base: { sha: baseSha, ref: "main", repo },
  };
  let opened = false,
    loseResponse = false;
  fakes.api.mockImplementation((path: string, method?: string, body?: typeof pull) => {
    if (path.startsWith("pulls?")) return opened ? [pull] : [];
    if (path === "git/ref/heads/" + branch) return { object: { sha: head } };
    if (path === "pulls" && method === "POST" && body) {
      opened = true;
      pull.body = body.body;
      pull.title = body.title;
      if (loseResponse) throw Error("Lost response");
      return pull;
    }
    throw Error("Unexpected API call");
  });
  const invoke = (publish = true) =>
    candidateBug(
      [
        "--file",
        join(root, "packet"),
        "--grant",
        join(root, "grant"),
        "--state-dir",
        root,
        "--json",
        ...(publish ? ["--publish"] : []),
      ],
      cwd,
    );
  return {
    grant,
    packet,
    write,
    invoke,
    pull,
    run,
    branch,
    lose: () => {
      loseResponse = true;
    },
  };
}

test("preview binds the reviewed handoff and checks ordered test bytes in the candidate tree", async () => {
  const { invoke, packet, grant, write } = fixture();
  await expect(invoke(false)).resolves.toMatchObject({ status: "prepared" });
  for (const patch of [
    { isolated: false },
    { offline: false },
    { testCommand: [] },
    { testPaths: ["other.test.ts"] },
    { testPaths: [...packet.testPaths].reverse() },
    { testPaths: [...packet.testPaths, "../outside"] },
    { testPaths: ["display.test.ts", "display.test.ts"] },
    { regression: { ...packet.regression, testDigest: hash("lie"), baseTestDigest: hash("lie") } },
  ]) {
    write("packet", { ...packet, ...patch });
    await expect(invoke(false)).rejects.toThrow();
  }
  write("packet", packet);
  write("grant", { ...grant, handoffDigest: hash("other") });
  await expect(invoke(false)).rejects.toThrow();
  expect(fakes.api).not.toHaveBeenCalled();
}, 30000);

test("prepare cannot publish, even using a valid claim, and multiple push URLs fail closed", async () => {
  const { invoke, grant, packet, write, run } = fixture();
  write("grant", { ...grant, actions: ["prepare"] });
  await expect(invoke(false)).resolves.toMatchObject({ status: "prepared" });
  await expect(invoke()).rejects.toThrow(/publish/i);
  write("grant", grant);
  for (const body of [
    "",
    "Closes #9",
    "Resolves: org/shop#9",
    "Fixes https://github.com/org/shop/issues/9",
  ]) {
    write("packet", { ...packet, publication: { ...packet.publication, body } });
    await expect(invoke()).rejects.toThrow();
  }
  write("packet", packet);
  run("remote", "set-url", "--add", "--push", "origin", "https://github.com/org/shop.git");
  run("remote", "set-url", "--add", "--push", "origin", "https://github.com/org/other.git");
  await expect(invoke()).rejects.toThrow();
  expect(fakes.push).not.toHaveBeenCalled();
  expect(fakes.api).not.toHaveBeenCalled();
}, 30000);

test("grant withdrawal between branch creation and publication blocks the PR", async () => {
  const { invoke, grant, write } = fixture();
  fakes.push.mockImplementation(() => write("grant", { ...grant, actions: ["prepare"] }));
  await expect(invoke()).rejects.toThrow(/changed/);
  expect(fakes.push).toHaveBeenCalledOnce();
  expect(fakes.api.mock.calls.some(([, method]) => method === "POST")).toBe(false);
}, 30000);

test.each([true, false])(
  "reconcile exact reviewed publication without replay, lost=%s",
  async (lost) => {
    const { invoke, packet, pull, branch, lose } = fixture();
    if (lost) {
      lose();
      await expect(invoke()).rejects.toThrow(/Lost response/);
    } else await expect(invoke()).resolves.toMatchObject({ status: "published" });
    const result = await invoke();
    expect(result).toMatchObject({
      status: "reconciled",
      number: 11,
      target: {
        number: 11,
        author: "alice",
        branch,
        area: "display",
        severity: "low",
        evidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(pull.body).toBe(
      packet.publication.body +
        "\n\nRefs #9.\n\nRegression verified by unit. Evidence digest " +
        result.evidenceDigest +
        ".",
    );
    expect(fakes.push).toHaveBeenCalledWith(
      "push",
      "--no-follow-tags",
      "--force-with-lease=refs/heads/" + branch + ":",
      "origin",
      packet.regression.head + ":refs/heads/" + branch,
    );
    const expected = { author: "alice", title: pull.title, body: pull.body };
    const target = {
      repository: "org/shop",
      branch,
      head: packet.regression.head,
      baseSha: packet.regression.baseSha,
      issue: 9,
    };
    for (const patch of [
      { state: "closed" },
      { draft: true },
      { user: { login: "bob" } },
      { title: "Edited" },
      { body: "Refs #9." },
      { body: pull.body + "\nFixes #9." },
      { head: { ...pull.head, sha: regression.head } },
    ]) {
      expect(() => reconcilePull([{ ...pull, ...patch }], target, expected)).toThrow();
    }
    expect(() => reconcilePull([pull, pull], target, expected)).toThrow();
    expect(() => reconcilePull([], target, expected)).toThrow();
    pull.number++;
    await expect(invoke()).rejects.toThrow(/Published PR drift/);
    expect(fakes.push).toHaveBeenCalledOnce();
    expect(fakes.api.mock.calls.filter(([, method]) => method === "POST")).toHaveLength(1);
  },
  30000,
);
