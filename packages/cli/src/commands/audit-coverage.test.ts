import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAuditCommand } from "./audit-runner";

const state = vi.hoisted(() => ({ root: "", args: [] as string[] }));
vi.mock("../cli-context", () => ({
  getDefaultRepoRoot: () => state.root,
  getCliArgs: () => state.args.length ? state.args : ["audit", "validate-coverage", "--file", "coverage.json", "--json"],
}));

const fixture = readFileSync("docs/examples/release-coverage.json", "utf8");

async function validate(evidence: unknown) {
  writeFileSync(join(state.root, "coverage.json"), JSON.stringify(evidence));
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  await runAuditCommand();
  expect(stdout).toHaveBeenCalledTimes(1);
  return JSON.parse(stdout.mock.calls[0][0]);
}

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), "prs-release-coverage-"));
});

afterEach(() => {
  state.args = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(state.root, { recursive: true, force: true });
});

describe("audit release coverage", () => {
  it("reports both compatible Composer updates and each schedule status", async () => {
    expect(await validate(JSON.parse(fixture))).toMatchObject({
      status: "complete",
      lockfiles: [{
        ecosystem: "composer", status: "complete", checkedCount: 2,
        findings: [
          { package: "drupal/graphql_core_schema", lockedVersion: "1.0.29", targetVersion: "1.0.30", status: "compatible" },
          {
            package: "phpstan/phpstan-phpunit", lockedVersion: "2.1.3", targetVersion: "2.1.4", status: "compatible",
            schedule: { preparation: { status: "active" }, deployment: { status: "paused" } },
          },
        ],
      }, { ecosystem: "npm", status: "complete" }],
    });
  });

  it.each([
    ["advisory only", { kind: "advisory" }, "missing-release-comparison"],
    ["stale observation", { observedAt: "2026-11-26T12:03:00Z" }, "stale-observation"],
    ["different revision", { revision: "e283b5b48d70e6a4d6a1eb99c4e087dcc1c33251" }, "baseline-mismatch"],
    ["unreachable source", {
      checkedCount: 0,
      gaps: [{ scope: "composer.lock", reason: "unreachable", detail: "Registry timeout" }],
    }, "unreachable"],
  ])("marks Composer incomplete with %s and retains verified npm findings", async (_name, change, reason) => {
    const evidence = JSON.parse(fixture);
    Object.assign(evidence.observations[0], change, { findings: [] });
    expect(await validate(evidence)).toMatchObject({
      status: "incomplete",
      lockfiles: [{
        path: "composer.lock", status: "incomplete",
        gaps: expect.arrayContaining([expect.objectContaining({ reason })]),
        findings: [],
      }, {
        path: "assets/package-lock.json", status: "complete",
        findings: [{ package: "example-dependency", targetVersion: "1.0.1" }],
      }],
    });
  });

  it("keeps verified findings from a partially checked lockfile", async () => {
    const evidence = JSON.parse(fixture);
    const composer = evidence.observations[0];
    composer.checkedCount = 1;
    composer.findings.pop();
    composer.gaps = [{ scope: "phpstan/phpstan-phpunit", reason: "excluded", detail: "Fixture exclusion" }];
    expect(await validate(evidence)).toMatchObject({
      status: "incomplete",
      lockfiles: [{
        status: "incomplete", checkedCount: 1,
        gaps: [{ scope: "phpstan/phpstan-phpunit", reason: "excluded" }],
        findings: [{ package: "drupal/graphql_core_schema" }],
      }, { status: "complete" }],
    });
  });

  it("requires coverage for every detected lockfile even within a single ecosystem", async () => {
    const evidence = JSON.parse(fixture);
    evidence.lockfiles.push({ ecosystem: "npm", path: "admin/package-lock.json", packageCount: 1 });
    expect(await validate(evidence)).toMatchObject({
      status: "incomplete",
      lockfiles: [{ status: "complete" }, { status: "complete" }, {
        path: "admin/package-lock.json", status: "incomplete",
        gaps: [{ reason: "missing-release-comparison" }],
      }],
    });
  });

  it("marks unaccounted packages incomplete", async () => {
    const evidence = JSON.parse(fixture);
    evidence.lockfiles[0].packageCount = 3;
    expect(await validate(evidence)).toMatchObject({
      status: "incomplete",
      lockfiles: [{ gaps: [{ reason: "unchecked-entries" }] }, { status: "complete" }],
    });
  });

  it("rejects duplicate release evidence for a single lockfile", async () => {
    const evidence = JSON.parse(fixture);
    evidence.observations.push(evidence.observations[0]);
    await expect(validate(evidence)).rejects.toThrow(/duplicate release observation/i);
  });

  it("reports package coverage as not applicable for a project with no detected locks", async () => {
    const evidence = JSON.parse(fixture);
    evidence.lockfiles = [];
    evidence.observations = [];
    expect(await validate(evidence)).toMatchObject({ status: "not-applicable", lockfiles: [] });
  });
});

describe("audit validate-handoff", () => {
  const read = (file: string) => JSON.parse(readFileSync(`docs/examples/update-${file}.json`, "utf8"));
  let handoff: ReturnType<typeof read>;
  let coverage: ReturnType<typeof read>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T13:00:00Z"));
    handoff = read("handoff");
    coverage = read("coverage");
    state.args = ["audit", "validate-handoff", "--file", "handoff.json", "--coverage", "coverage.json",
      "--repository", handoff.repository, "--base-sha", handoff.baseSha, "--json"];
  });

  async function run(refreshReceipt = false) {
    const data = JSON.stringify(coverage, null, 2) + "\n";
    if (refreshReceipt) handoff.coverageSha256 = createHash("sha256").update(data).digest("hex");
    writeFileSync(join(state.root, "coverage.json"), data);
    writeFileSync(join(state.root, "handoff.json"), JSON.stringify(handoff));
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {}).mockClear();
    await runAuditCommand();
    expect(stdout).toHaveBeenCalledTimes(1);
    return JSON.parse(stdout.mock.calls[0][0]);
  }

  it("emits stable groups once per key, without a forge or tracker", async () => {
    const first = await run();
    expect(first).toMatchObject({ version: 1, repository: handoff.repository, baseSha: handoff.baseSha,
      coverageSha256: handoff.coverageSha256, status: "validated",
      groups: [{ owner: "web", releasePath: "site", updates: handoff.updates }], held: [] });
    handoff.updates.push(handoff.updates[0]);
    handoff.updates.reverse();
    expect(await run()).toEqual(first);
  });

  it.each(["owner", "releasePath"])("splits groups by %s", async field => {
    handoff.updates[0][field] = "other";
    expect((await run()).groups).toHaveLength(2);
  });

  it.each(["open", "merged", "deployed", "unknown"])("keeps %s distinct and out of proposed work", async state => {
    handoff.updates[0].state = state;
    expect(await run()).toMatchObject({ groups: [{ updates: [handoff.updates[1]] }], held: [{ state }] });
  });

  it.each([{ risk: "major" }, { risk: "unknown" }, { risk: "migration" }, { risk: "security" },
    { exclusions: ["manual recovery"] }, { compatibilityEvidence: "unverified" }, { targetVersion: "1.0.31" }])(
    "holds exceptions and unsupported claims %j", async change => {
      Object.assign(handoff.updates[0], change);
      expect(await run()).toMatchObject({ groups: [{ updates: [handoff.updates[1]] }], held: [{ reasons: expect.any(Array) }] });
    });

  it.each(["2.0.0", "1.0.29", "1.0.20", "latest", "1.0.31-rc1"])("holds a misclassified version %s", async version => {
    coverage.observations[0].findings[0].targetVersion = handoff.updates[0].targetVersion = version;
    expect((await run(true)).held).toMatchObject([{ reasons: ["unsupported-version"] }]);
  });

  it.each([0, 2])("holds only the affected scope for incomplete observation %i", async index => {
    coverage.observations[index].checkedCount = 1;
    expect(await run(true)).toMatchObject({ groups: [{ updates: [handoff.updates[1]] }], held: [{ path: "composer.lock" }] });
  });

  it("holds the whole run on unbounded inventory gaps", async () => {
    coverage.inventoryGaps = [{ scope: "unknown", reason: "unavailable", detail: "Missing inventory" }];
    expect((await run(true)).groups).toEqual([]);
  });

  it("requires a fresh advisory check in addition to the release comparison", async () => {
    coverage.observations.pop();
    expect((await run(true)).held).toMatchObject([{ reasons: ["incomplete-advisory"] }]);
  });

  it.each([{ status: "held" }, { status: "scheduled" }, { schedule: { preparation: { status: "active", evidence: "daily" } } }])(
    "preserves existing holds and scheduled work %j", async change => {
      Object.assign(coverage.observations[0].findings[0], change);
      expect((await run(true)).held).toHaveLength(1);
    });

  it.each([{ issueKey: "alias" }, { state: "open" }, { targetVersion: "1.1.1" }])("rejects conflicting identities %j", async change => {
    handoff.updates.push({ ...handoff.updates[0], ...change });
    await expect(run()).rejects.toThrow(/conflict/i);
  });

  it.each([{ baseSha: "c".repeat(40) }, { version: 2 }, { repository: "other/project" }])(
    "refuses unsupported or unbound input %j", async change => {
      Object.assign(handoff, change);
      await expect(run()).rejects.toThrow(/handoff/i);
    });

  it("rejects changed coverage even if its JSON is still valid", async () => {
    coverage.inventoryGaps = [];
    await expect(run()).rejects.toThrow(/receipt/i);
  });

  it("matches the caller's current base even when both input files agree", async () => {
    state.args[9] = "a".repeat(40);
    await expect(run()).rejects.toThrow(/baseline/i);
  });

  it("rejects a stale run", async () => {
    vi.setSystemTime(new Date("2026-11-28T13:00:00Z"));
    await expect(run()).rejects.toThrow(/stale/i);
  });

  it("rejects publication flags before execution", async () => {
    state.args.push("--issue", "390");
    await expect(run()).rejects.toThrow(/unknown option/i);
  });
});
