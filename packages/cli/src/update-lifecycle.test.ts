import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateUpdateHandoff } from "./update-handoff";
import { validatePolicy, planUpdates, inspectIndex, replacePin, validateLock, hash } from "./update-lifecycle-plan";
import { executeLifecycle } from "./update-lifecycle-run";

const handoff = readFileSync("docs/examples/update-handoff.json");
const coverage = readFileSync("docs/examples/update-coverage.json");
const { repository, baseSha, updates } = JSON.parse(handoff.toString());
const policy = {
  version: 1,
  repository,
  enabled: true,
  autoMerge: true,
  branch: "maintenance/daily",
  owner: "web",
  releasePath: "site",
  requiredChecks: ["security", "remote-verification"],
  checkApp: "independent-ci",
  verificationWorker: "example/worker@sha256:" + "d".repeat(64),
  verificationPolicy: "e".repeat(64),
  reviewers: ["alice"],
  maxAgeSeconds: 86400,
  automaticUpdates: { patch: true, minor: true, major: false },
  exceptions: {},
};
const inventory: Parameters<typeof planUpdates>[1] = {
  version: 1,
  components: updates.map((u: any) => ({ type: u.ecosystem, path: u.path, owner: u.owner })),
};
const now = "2026-11-27T12:10:00Z";
const head = "a".repeat(40),
  tree = "b".repeat(40),
  landed = "c".repeat(40);
// Cross-checked with the standalone verification publisher's wire format.
const inputDigest = "90cc52367765e1f518ef8889e21c0896b4868446b9ab5f50f097929a8c982824";
const attempt = "12345678-1234-4234-8234-123456789abc";
const externalId = inputDigest + ":" + attempt;
const detailsUrl = "https://github.com/" + repository + "/actions/runs/123/attempts/1";
const branch = policy.branch + "-" + baseSha.slice(0, 12);
let state: string;
beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(now));
  state = mkdtempSync(join(tmpdir(), "prs-update-state-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(state, { recursive: true, force: true });
});

function plan(reviewers = policy.reviewers) {
  const validated = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  return planUpdates({ ...policy, reviewers }, inventory, inventory, validated, hash(handoff));
}
function fixture(reviewers = policy.reviewers) {
  const candidate = { repository, baseSha, head, tree, branch, number: 13, author: "robot" };
  const live = {
    ...candidate,
    closed: false,
    strict: true,
    unresolved: false,
    mergeable: true,
    tip: baseSha,
    checks: policy.requiredChecks.map((name) => ({
      name,
      head_sha: head,
      external_id: externalId,
      details_url: detailsUrl,
      app: { slug: policy.checkApp },
      status: "completed",
      conclusion: "success",
      completed_at: now,
    })),
    reviews: [{ user: { login: "alice" }, state: "APPROVED", commit_id: head, submitted_at: now }],
  };
  let published = false,
    opened = false,
    merged = false;
  const provider = {
    confirm: vi.fn(),
    issues: vi.fn(() => [11, 12]),
    build: vi.fn(() => ({ head, tree })),
    reproduce: vi.fn(() => tree),
    branchHead: () => (published ? head : null),
    push: vi.fn(() => {
      published = true;
    }),
    pulls: () => (opened ? [candidate] : []),
    open: vi.fn(() => {
      opened = true;
    }),
    pull: () => candidate,
    requestReview: vi.fn(),
    requestVerification: vi.fn(),
    live: vi.fn(() => live),
    merge: vi.fn(() => {
      merged = true;
    }),
    landed: vi.fn(() => (merged ? { sha: landed, tree, baseSha, head } : null)),
  };
  const run = (mode: "prepare" | "verify" | "merge") =>
    executeLifecycle(mode, plan(reviewers), state, provider);
  return { provider, run, live };
}

it("prepares a single PR, requests independent review and verifies one normal merge with a non-DSM provider", () => {
  const { run, provider } = fixture();
  expect(plan().updates).toHaveLength(2);
  for (let i = 0; i < 2; ++i) {
    expect(run("prepare")).toMatchObject({ status: "prepared", number: 13 });
    expect(run("verify")).toMatchObject({ status: "requested", head });
  }
  for (let i = 0; i < 2; ++i)
    expect(run("merge")).toMatchObject({ status: "merged", sha: landed, deployed: false });
  for (const call of [
    provider.push,
    provider.open,
    provider.requestReview,
    provider.requestVerification,
    provider.merge,
  ])
    expect(call).toHaveBeenCalledOnce();
});
it("keeps App-only merges blocked until the configured App approves the verified head", () => {
  const { run, provider, live } = fixture(["reviewer[bot]"]);
  run("prepare");
  run("verify");
  const [approval] = live.reviews;
  for (const reviews of [
    [],
    [approval],
    [{ ...approval, user: { login: "other[bot]" } }],
    [{ ...approval, user: { login: "reviewer[bot]" }, commit_id: baseSha }],
  ]) {
    live.reviews = reviews;
    expect(() => run("merge")).toThrow(/independent exact-head approval/);
  }
  live.reviews = [{ ...approval, user: { login: "reviewer[bot]" } }];
  live.checks.pop();
  expect(() => run("merge")).toThrow(/Missing trusted current check/);
  expect(provider.merge).not.toHaveBeenCalled();
});

it("requires immutable worker and policy pins only for automatic merging", () => {
  for (const change of [
    { verificationWorker: undefined },
    { verificationPolicy: undefined },
    { verificationWorker: "example/worker:latest" },
    { verificationWorker: ["example/worker@sha256:" + "d".repeat(64)] },
    { verificationPolicy: "e".repeat(63) },
  ]) {
    expect(() => validatePolicy({ ...policy, ...change } as typeof policy)).toThrow(/verification pins/i);
  }
  const unpinned = { ...policy, verificationWorker: undefined, verificationPolicy: undefined };
  expect(() => validatePolicy({ ...unpinned, autoMerge: false })).not.toThrow();
  expect(() => validatePolicy({ ...unpinned, enabled: false, autoMerge: false })).not.toThrow();
});

it.each([
  ["different attempts", inputDigest + ":12345678-1234-4234-8234-123456789abd"],
  ["missing identity", undefined],
  ["invalid UUID", inputDigest + ":12345678-1234-1234-8234-123456789abc"],
  ["trailing data", externalId + ":extra"],
  ["non-string identity", [externalId]],
])("rejects %s on a successful check", (_reason, id) => {
  const { run, provider, live } = fixture();
  run("prepare");
  run("verify");
  Object.assign(live.checks[1], { external_id: id });
  expect(() => run("merge")).toThrow(/verification/i);
  expect(provider.merge).not.toHaveBeenCalled();
});

it("rejects an internally consistent run for different verification inputs", () => {
  const { run, provider, live } = fixture();
  run("prepare");
  run("verify");
  for (const check of live.checks) check.external_id = "0".repeat(64) + ":" + attempt;
  expect(() => run("merge")).toThrow(/verification/i);
  expect(provider.merge).not.toHaveBeenCalled();
});

it("rejects conflicting workflow attempt links even if the external ID is repeated", () => {
  const { run, provider, live } = fixture();
  run("prepare");
  run("verify");
  live.checks[1].details_url = detailsUrl.replace("attempts/1", "attempts/2");
  expect(() => run("merge")).toThrow(/verification/i);
  expect(provider.merge).not.toHaveBeenCalled();
});

it.each(["external_id", "details_url"] as const)("rejects a complete run switch between reads via %s", (field) => {
  const { run, provider, live } = fixture();
  run("prepare");
  run("verify");
  const replacement = structuredClone(live);
  for (const check of replacement.checks)
    check[field] = field === "external_id" ? externalId.slice(0, -1) + "d" : detailsUrl.slice(0, -1) + "2";
  provider.live.mockReturnValueOnce(live).mockReturnValueOnce(replacement);
  expect(() => run("merge")).toThrow(/verification/i);
  expect(() => run("merge")).toThrow(/Unresolved/);
  expect(provider.merge).not.toHaveBeenCalled();
});

it("recovers lost creation and merge responses without repeating remote writes", () => {
  const { run, provider } = fixture();
  for (const call of [provider.push, provider.open, provider.merge]) {
    const original = call.getMockImplementation()!;
    call.mockImplementationOnce(() => {
      original();
      throw Error("lost response");
    });
  }
  expect(() => run("prepare")).toThrow("lost response");
  expect(() => run("prepare")).toThrow("lost response");
  run("prepare");
  run("verify");
  expect(() => run("merge")).toThrow("lost response");
  expect(run("merge")).toMatchObject({ sha: landed });
  for (const call of [provider.push, provider.open, provider.merge]) expect(call).toHaveBeenCalledOnce();
});
it.each([
  "self-approval",
  "stale",
  "head",
  "tip",
  "tree",
  "check",
  "app",
  "unresolved",
  "dismissed",
  "conflict",
  "changes",
])("holds %s before merge", (reason) => {
  const { run, provider, live } = fixture();
  run("prepare");
  run("verify");
  if (reason === "self-approval") live.reviews[0].user.login = "robot";
  if (reason === "stale") live.checks[0].completed_at = "2020-12-01";
  if (reason === "head" || reason === "tree" || reason === "tip") live[reason] = landed;
  if (reason === "check") live.checks.pop();
  if (reason === "app") live.checks[0].app.slug = "fake";
  if (reason === "unresolved") live.unresolved = true;
  if (reason === "dismissed") live.reviews[0].state = "DISMISSED";
  if (reason === "conflict") live.mergeable = false;
  if (reason === "changes")
    live.reviews.push({ ...live.reviews[0], user: { login: "bob" }, state: "CHANGES_REQUESTED" });
  expect(() => run("merge")).toThrow();
  expect(provider.merge).not.toHaveBeenCalled();
});
it("rechecks eligibility after the merge intent and verifies both parents and landed tree", () => {
  const { run, provider, live } = fixture();
  run("prepare");
  run("verify");
  provider.live.mockReturnValueOnce(live).mockReturnValueOnce({ ...live, tip: landed });
  expect(() => run("merge")).toThrow();
  expect(provider.merge).not.toHaveBeenCalled();
  provider.landed.mockReturnValue({ sha: landed, tree: head, baseSha, head });
  expect(() => run("merge")).toThrow();
  expect(provider.merge).not.toHaveBeenCalled();
});
it("reconciles unrelated inventory and isolates changed lock, workspace and patch ownership", () => {
  const evidence = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  const base = inventory.components.map((row, i) => ({
    ...row, manifest: i ? "assets/package.json" : "composer.json",
  }));
  const run = (components: typeof inventory.components) =>
    planUpdates(policy, { version: 1, components: base }, { version: 1, components }, evidence, hash(handoff));
  const image = { type: "docker", owner: "web", path: "tests/compose.yml", source: "example/search" };
  expect(run([...base, image]).updates).toHaveLength(2);
  expect(run([...base].reverse()).updates).toHaveLength(2);
  expect(run([base[0]]).updates.map(u => u.path)).toEqual(["composer.lock"]);
  expect(run([{ ...base[0], owner: "other" }, base[1]]).updates.map(u => u.path)).toEqual(["assets/package-lock.json"]);
  const workspace = { ...image, type: "workspace", path: "assets/sub/package.json", source: base[1].path };
  expect(run([...base, workspace]).updates.map(u => u.path)).toEqual(["composer.lock"]);
  const patch = { ...image, type: "composer-patch", path: "test.patch", manifest: "composer.json" };
  expect(run([...base, patch]).updates.map(u => u.path)).toEqual(["assets/package-lock.json"]);
  expect(run([]).held).toHaveLength(2);
  expect(() => run([...base, base[0]])).toThrow(/inventory/i);
  expect(() => run([...base, { ...image, path: "" }])).toThrow(/inventory/i);
});
it("holds stale audit runs and invalid inventory even if the local policy would approve", () => {
  const evidence = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  expect(() => planUpdates(policy, { ...inventory, version: 2 }, inventory, evidence, hash(handoff))).toThrow(/inventory/i);
  expect(() => planUpdates({ ...policy, version: 2 }, inventory, inventory, evidence, hash(handoff))).toThrow();
  expect(
    planUpdates(
      { ...policy, exceptions: { "example-dependency": "manual" } },
      inventory,
      inventory,
      evidence,
      hash(handoff),
    ).updates,
  ).toHaveLength(1);
  vi.advanceTimersByTime(86400000);
  expect(() => plan()).toThrow(/stale/i);
});
it.each(["dev", "devOptional", "optional", "peer", "inBundle", "extraneous", "hasShrinkwrap", "link", "hasInstallScript"])(
  "rejects added, removed or changed npm %s flags on the selected package",
  (flag) => {
    const lock = (version: string, value?: boolean) => ({
      packages: { "node_modules/example-dependency": { version, ...(value === undefined ? {} : { [flag]: value }) } },
    });
    for (const [from, to] of [[true, undefined], [undefined, true], [false, true], [true, false], [undefined, false]]) {
      expect(() => validateLock("npm", lock("1.0.0", from), lock("1.0.1", to), [updates[1]])).toThrow();
    }
    if (!["link", "hasInstallScript"].includes(flag)) {
      validateLock("npm", lock("1.0.0", true), lock("1.0.1", true), [updates[1]]);
    }
  },
);
it("rejects additional lock mutations, including nested npm dependency drift", () => {
  const before = {
    packages: { "node_modules/example-dependency": { version: "1.0.0" }, extra: { version: "3.0.0" } },
  };
  const after = structuredClone(before);
  after.packages["node_modules/example-dependency"].version = "1.0.1";
  validateLock("npm", before, after, [updates[1]]);
  after.packages.extra.version = "3.0.1";
  expect(() => validateLock("npm", before, after, [updates[1]])).toThrow();
});
it("restricts stateless image edits to one reviewed declaration and a digest covering both Linux architectures", () => {
  const digest = "sha256:" + "d".repeat(64);
  const index = Buffer.from(
    JSON.stringify({
      manifests: ["amd64", "arm64"].map((architecture) => ({ digest, platform: { os: "linux", architecture } })),
    }),
  );
  const image = {
    package: "prom/node-exporter",
    lockedVersion: "v1.0.1",
    targetVersion: "v1.0.2",
    digest: "sha256:" + hash(index),
  };
  const line = "    image: prom/node-exporter:v1.0.1@" + digest + "\n";
  inspectIndex(index, image.digest);
  expect(() => inspectIndex(index, digest)).toThrow();
  expect(replacePin(line, image)).toBe("    image: prom/node-exporter:v1.0.2@" + image.digest + "\n");
  expect(() => replacePin(line + line, image)).toThrow();
  expect(() => replacePin(line.replace("1.0.1", "1.0.0"), image)).toThrow();
});

it("holds packages with ambiguous locks or a tracked Composer patch without blocking unrelated pins", () => {
  const validated = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  const components = [
    { type: "composer", path: "composer.lock", manifest: "composer.json", owner: "web" },
    { type: "npm", path: "assets/package-lock.json", manifest: "assets/package.json", owner: "web" },
  ];
  for (const [conflict, remaining] of [
    [{ type: "unresolved", path: "assets/package.json", source: "ambiguous-lock", owner: "web" }, "composer"],
    [
      {
        type: "composer-patch",
        path: "fix.patch",
        manifest: "composer.json",
        source: "drupal/graphql_core_schema",
        owner: "web",
      },
      "npm",
    ],
  ] as const) {
    const snapshot = { version: 1, components: [...components, conflict] };
    const result = planUpdates(policy, snapshot, snapshot, validated, hash(handoff));
    expect(result.updates.map((u) => u.ecosystem)).toEqual([remaining]);
    expect(result.held).toHaveLength(1);
  }
});

it("requires explicit boolean opt-in for transitive solver changes", () => {
  expect(() => validatePolicy({ ...policy, allowTransitiveLockChanges: "yes" } as unknown as typeof policy)).toThrow();
});

it("protects held packages from indirect removal even in opted-in groups", () => {
  const validated = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  validated.held.push({ ...updates[0], package:"held-child", issueKey:"held-child", reasons:["excluded"] });
  const reviewed = planUpdates({ ...policy, allowTransitiveLockChanges:true }, inventory, inventory, validated, hash(handoff));
  expect(reviewed.protectedPackages).toContainEqual({path:updates[0].path, name:"held-child"});
});

it("accepts only the signed npm security minor bound to the base policy and exact batch", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trusted = { ...policy, reviewers: ["reviewer[bot]"], securityPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString() };
  const input = JSON.parse(handoff.toString()), report = JSON.parse(coverage.toString());
  const edit = input.updates[1];
  edit.risk = "security";
  edit.targetVersion = report.observations[1].findings[0].targetVersion = "1.1.0";
  const advisory = report.observations[3];
  advisory.security = [{
    package: edit.package, id: "GHSA-abcd-1234-5678", source: advisory.sources[0], severity: "medium",
    manifest: "assets/package.json", affectedFrom: "1.0.0", fixedFrom: "1.0.1", fixedUntil: "2.0.0",
    scanSha256: "b".repeat(64),
    occurrences: [{ path: "node_modules/" + edit.package, role: "development", installed: "1.0.0", candidate: "1.1.0" }],
  }];
  report.lockfiles[1].proof = { baseSha256: "d".repeat(64), candidateSha256: "e".repeat(64), solverVersion: "11.0.0" };
  const snapshot = { version: 1, components: inventory.components.map(row => ({ ...row, manifest: row.type === "npm" ? "assets/package.json" : "composer.json" })) };
  const bytes = Buffer.from(JSON.stringify(report));
  input.coverageSha256 = hash(bytes);
  input.securityBatch = { tree, policySha256: hash(JSON.stringify(trusted)), issueKeys: input.updates.map((u: any) => u.issueKey).sort() };
  input.securityBatch.signature = sign(null, Buffer.from(JSON.stringify(input)), privateKey).toString("base64");
  const run = (p = trusted) => planUpdates(p, snapshot, snapshot, validateUpdateHandoff(input, bytes, input), hash(JSON.stringify(input)));
  expect(run().updates.map(u => u.risk)).toEqual(["security", "compatible"]);
  expect(run({ ...trusted, autoMerge: false }).updates.map(u => u.risk)).toEqual(["compatible"]);
  expect(run({ ...trusted, exceptions: { [edit.package]: "manual" } }).updates.map(u => u.risk)).toEqual(["compatible"]);
  input.securityBatch.tree = "f".repeat(40);
  expect(run().held[0].reasons).toContain("untrusted-security-batch");
});
