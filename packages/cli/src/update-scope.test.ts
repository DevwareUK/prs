import { validateReleaseCoverage } from "./release-coverage";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { validateUpdateHandoff } from "./update-handoff";
import { hash } from "./update-lifecycle-plan";

const example = (name: string) => JSON.parse(readFileSync("docs/examples/update-" + name + ".json", "utf8"));
function fixture() {
  const input = example("handoff"), receipt = example("coverage");
  const [edit] = input.updates;
  const release = receipt.observations.find((o: any) => o.kind === "release" && o.path === edit.path);
  const advisory = receipt.observations.find((o: any) => o.kind === "advisory" && o.path === edit.path);
  release.findings = [release.findings[0]];
  const lock = receipt.lockfiles[0];
  lock.proof = { baseSha256: "a".repeat(64), candidateSha256: "b".repeat(64),
    solverVersion: "2.11.4", solverSha256: "c".repeat(64) };
  receipt.inventoryGaps = [{ scope: "docker/Dockerfile", reason: "unresolved-selector", detail: "Unknown base", impact: "infrastructure" }];
  for (const row of [release, advisory]) {
    row.checkedCount = 1;
    row.gaps = [{ scope: "vendor/other", reason: "unsupported-source", detail: "Unverified fork" }];
  }
  const run = () => {
    const bytes = Buffer.from(JSON.stringify(receipt));
    input.coverageSha256 = hash(bytes);
    return validateUpdateHandoff(input, bytes, input, Date.parse("2026-11-27T12:10:00Z"));
  };
  return { input, receipt, edit, release, advisory, lock, run };
}
it("keeps all gaps visible while accepting an independently covered patch alongside a held major", () => {
  const { release, edit, run } = fixture();
  release.findings.push({ ...release.findings[0], targetVersion: "2.0.0", status: "held" });
  expect(run().groups[0]?.updates).toEqual([edit]);
  expect(run().gaps).toHaveLength(3);
  expect(run().held[0].ecosystem).toBe("npm");
});
it.each(["unknown", "excluded", "untyped", "same target", "other compatible", "scheduled", "affected", "count", "duplicate", "stale", "no proof", "patched"])("holds %s evidence", (kind) => {
  const { release, receipt, advisory, edit, lock, run } = fixture();
  const finding = release.findings[0];
  if (kind === "unknown") release.gaps[0].reason = "registry-outage";
  if (kind === "excluded") edit.exclusions.push("review");
  if (kind === "untyped") delete receipt.inventoryGaps[0].impact;
  if (kind === "same target") release.findings.push({ ...finding, status: "held" });
  if (kind === "other compatible") release.findings.push({ ...finding, targetVersion: "1.0.31" });
  if (kind === "scheduled") release.findings.push({ ...finding, targetVersion: "2.0.0", status: "scheduled" });
  if (kind === "affected") advisory.gaps[0].scope = edit.package;
  if (kind === "count") advisory.checkedCount++;
  if (kind === "duplicate") { advisory.gaps.push(advisory.gaps[0]); lock.packageCount++; release.checkedCount++; }
  if (kind === "stale") advisory.observedAt = "2026-11-26T12:10:00Z";
  if (kind === "no proof") delete lock.proof;
  if (kind === "patched") receipt.inventoryGaps = [{ scope: edit.path, reason: "patched-owners-manual", detail: "patch", impact: "composer-patches", packages: [edit.package] }];
  expect(run().held.map((e) => e.package)).toContain(edit.package);
});
it("preserves a mixed issue's held key outside the updater's edit list", () => {
  const { input, receipt, run } = fixture();
  const manual = input.updates.pop();
  receipt.heldProposals = [{ ...manual, exclusions: ["manifest-change"] }];
  expect(run().held[0]).toMatchObject({ issueKey: manual.issueKey, reasons: expect.arrayContaining(["excluded"]) });
  receipt.heldProposals = [manual];
  expect(() => run()).toThrow(/Invalid release coverage/);
});
it.each(["composer.json", "vendor/a", "other", "composer.lock"])("does not reclassify %s as infrastructure", (scope) => {
  const { receipt, edit, run } = fixture();
  Object.assign(receipt.inventoryGaps[0], { scope, reason: "partial-inventory" });
  expect(run().held.find((h) => h.package === edit.package)?.reasons).toContain("inventory-gaps");
});
it("blocks an active preparation even on a held finding", () => {
  const { release, edit, run } = fixture();
  edit.exclusions.push("manual");
  Object.assign(release.findings[0], { status: "held", schedule: { preparation: { status: "active", evidence: "job" } } });
  expect(run().held.find((h) => h.package === edit.package)?.reasons).toContain("existing-preparation");
});
it("preserves ambiguous legacy decisions without proof", () => {
  const { release, receipt, edit, lock, advisory, run } = fixture();
  delete lock.proof;
  receipt.inventoryGaps = [];
  for (const row of [release, advisory]) Object.assign(row, { checkedCount: 2, gaps: [] });
  release.findings.push({ ...release.findings[0], targetVersion: "2.0.0", status: "held" });
  expect(run().held.find((h) => h.package === edit.package)?.reasons).toContain("unverified-finding");
});
it("holds the parent if a linked lock lacks a fresh matching advisory or forms a cycle", () => {
  const { receipt, run, input } = fixture();
  const npm = input.updates[1];
  const lock = receipt.lockfiles.find((l: any) => l.path === npm.path);
  const target = "local/package-lock.json";
  lock.proof = { baseSha256: "d".repeat(64), candidateSha256: "e".repeat(64), solverVersion: "11.0.0" };
  const sources = receipt.observations.filter((o: any) => o.path === npm.path);
  receipt.lockfiles.push({ ecosystem: "npm", path: target, packageCount: lock.packageCount });
  const children = sources.map((o: any) => ({ ...o, path: target, findings: [] }));
  receipt.observations.push(...children);
  const keys = ["node_modules/b", "../local"];
  receipt.workspaces = keys.map(location => ({ location, path: lock.path, target, name: "b", version: "1.0.0" }));
  lock.packageCount += 2;
  for (const row of sources) row.gaps = keys.map(scope => ({ scope, reason: "unsupported-source", detail: "link" }));
  const eligible = () => run().groups.flatMap((g) => g.updates).some((u) => u.package === npm.package);
  expect(eligible()).toBe(true);
  const advisory = children.find((c: any) => c.kind === "advisory");
  const time = advisory.observedAt;
  const advisoryRef = advisory.resultRef;
  advisory.resultRef = children.find((c: any) => c.kind === "release").resultRef;
  expect(eligible()).toBe(false);
  advisory.resultRef = advisoryRef;
  advisory.observedAt = "2026-11-26T12:03:00Z";
  expect(eligible()).toBe(false);
  advisory.observedAt = time;
  receipt.workspaces[0].target = lock.path;
  expect(eligible()).toBe(false);
  receipt.workspaces[0].target = target;
  receipt.observations = receipt.observations.filter((o: any) => o !== advisory);
  expect(eligible()).toBe(false);
});

it("does not report complete scoped coverage when only release data is complete", () => {
  const { lock } = fixture();
  const report = example("coverage");
  report.lockfiles[0].proof = lock.proof;
  report.inventoryGaps = [];
  report.observations = report.observations.filter((row: any) => row.kind === "release");
  expect(validateReleaseCoverage(report, Date.parse("2026-11-27T12:10:00Z")).status).toBe("incomplete");
});

it("does not accept duplicate advisory observations for a scoped lock", () => {
  const { receipt, advisory, edit, run } = fixture();
  receipt.observations.push(structuredClone(advisory));
  expect(run().held.find(row => row.package === edit.package)?.reasons).toContain("incomplete-advisory");
});

it("does not count a release result again as scoped advisory evidence", () => {
  const { release, advisory, edit, run } = fixture();
  advisory.resultRef = release.resultRef;
  expect(run().held.find(row => row.package === edit.package)?.reasons).toContain("incomplete-advisory");
});

it("prioritises a covered Composer security patch and holds legacy or downgraded claims", () => {
  const { input, edit, advisory, run } = fixture();
  input.securityBatch = {
    tree: "a".repeat(40), policySha256: "b".repeat(64), issueKeys: [edit.issueKey], signature: "a".repeat(86) + "==",
  };
  edit.risk = "security";
  expect(run().held.find(h => h.issueKey === edit.issueKey)?.reasons).toContain("missing-security-evidence");
  advisory.security = [{
    package: edit.package, id: "CVE-2026-1234", severity: "High", source: advisory.sources[0],
    manifest: "composer.json", affectedFrom: "1.0.0", fixedFrom: "1.0.30", fixedUntil: "2.0.0",
    scanSha256: "c".repeat(64),
    occurrences: [{ path: edit.package, role: "production", installed: edit.lockedVersion, candidate: edit.targetVersion }],
  }];
  expect(run().groups[0]?.updates[0]).toEqual(edit);
  edit.risk = "compatible";
  expect(run().held[0].reasons).toContain("security-classification-required");
});

it.each(["unsigned", "unknown-range", "missing-scan", "duplicate", "other-source", "stale", "unresolved", "conflicting"])(
  "keeps a security patch held with %s evidence", kind => {
    const { input, edit, advisory, run } = fixture();
    edit.risk = "security";
    const finding = {
      package: edit.package, id: "CVE-2026-1234", severity: "High", source: advisory.sources[0],
      manifest: "composer.json", affectedFrom: "1.0.0", fixedFrom: "1.0.30", fixedUntil: "2.0.0",
      scanSha256: "c".repeat(64),
      occurrences: [{ path: edit.package, role: "production", installed: edit.lockedVersion, candidate: edit.targetVersion }],
    };
    advisory.security = [finding];
    if (kind !== "unsigned") input.securityBatch = {
      tree: "a".repeat(40), policySha256: "b".repeat(64), issueKeys: [edit.issueKey], signature: "a".repeat(86) + "==",
    };
    if (kind === "unknown-range") finding.fixedFrom = "^1.0.30";
    if (kind === "missing-scan") advisory.security[0].scanSha256 = null;
    if (kind === "duplicate") advisory.security.push(finding);
    if (kind === "other-source") finding.source = "https://unlisted.invalid/";
    if (kind === "stale") advisory.observedAt = "2026-11-27T11:59:00Z";
    if (kind === "unresolved") advisory.security.push({ ...finding, id: "CVE-2026-1235", fixedFrom: null });
    if (kind === "conflicting") advisory.security.push({ ...finding, id: "CVE-2026-1235", fixedFrom: "1.0.31" });
    expect(run().held.map(h => h.issueKey)).toContain(edit.issueKey);
  },
);

it("holds a compatible claim in a second lock for an affected version", () => {
  const { receipt, advisory, edit, run } = fixture();
  receipt.lockfiles.push({ path: "other/composer.lock", ecosystem: "composer", packageCount: 1 });
  receipt.observations.push({...advisory, path: "other/composer.lock", security: [{
    package: edit.package, id: "CVE-2026-1234", severity: "High", source: advisory.sources[0],
    manifest: "other/composer.json", affectedFrom: "1.0.0", fixedFrom: "1.0.30", fixedUntil: "2.0.0",
    scanSha256: null, occurrences: [],
  }]});
  expect(run().held[0].reasons).toContain("security-classification-required");
});
