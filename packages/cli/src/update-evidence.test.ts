import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildEvidence, publishEvidence, verifyEvidenceComment } from "./update-evidence";
import type { RepositoryComment } from "./integration-types";

const read = (key: string) => JSON.parse(readFileSync("docs/examples/update-" + key + ".json", "utf8"));
const sample = read("handoff");
const { repository, baseSha } = sample;
const marker = (key: string) => "<!-- prs:update-audit:" + key + " -->";
const issue = marker(sample.updates[0].issueKey);
function inputs(at = "2026-11-27T12:03:00Z", count = 1) {
  const coverage = read("coverage"),
    proposal = read("handoff");
  coverage.observations[0].observedAt = at;
  coverage.observations[0].sources = ["https://user:token@private.invalid/"];
  proposal.updates[0].compatibilityEvidence = coverage.observations[0].findings[0].evidence = "private notes";
  for (let i = 1; i < count; i++) {
    proposal.updates.push({ ...proposal.updates[0], issueKey: "pkg:" + i, package: "pkg" + i });
    coverage.observations[0].findings.push({ ...coverage.observations[0].findings[0], package: "pkg" + i });
  }
  const raw = Buffer.from(JSON.stringify(coverage));
  proposal.coverageSha256 = createHash("sha256").update(raw).digest("hex");
  return [Buffer.from(JSON.stringify(proposal)), raw, repository, baseSha] as const;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-27T13:00:00Z"));
});
afterEach(() => vi.useRealTimers());

it("exposes only scoped, structured evidence and rejects stale or mismatched issues", () => {
  const evidence = buildEvidence(issue, ...inputs());
  expect(evidence.body).toContain("drupal/graphql_core_schema");
  expect(evidence.body).toContain("1.0.30");
  expect(evidence.body).not.toMatch(/private notes|private\.invalid|token|example-dependency|phpstan|\.prs\/runs/);
  expect(verifyEvidenceComment(evidence.body, issue, ...inputs("2026-11-27T12:10:00Z"))).toBe(true);
  expect(verifyEvidenceComment(evidence.body.replace("1.0.30", "9.9.9"), issue, ...inputs())).toBe(false);
  expect(() => buildEvidence(marker("other"), ...inputs())).toThrow();
  expect(() => buildEvidence(issue + issue, ...inputs())).toThrow();
  vi.setSystemTime(new Date("2026-11-30T13:00:00Z"));
  expect(verifyEvidenceComment(evidence.body, issue, ...inputs())).toBe(false);
});
it("groups pins, refuses duplicate evidence and preserves the two issue artefacts", async () => {
  const body = issue + "\n" + marker(sample.updates[1].issueKey);
  const record = (id: number, body: string) =>
    ({
      id,
      body,
      url: "https://github.com/example/commerce/issues/9#issuecomment-" + id,
      author: "bot",
    }) as RepositoryComment;
  const comments = [record(1, "<!-- prs:issue-spec -->"), record(2, "<!-- prs:issue-plan -->")];
  const tracker = {
    getRepositoryIdentity: () => ({
      owner: "example",
      name: "commerce",
      url: "https://github.com/example/commerce",
    }),
    fetchIssueDetails: async () => ({
      title: "Updates",
      body,
      url: "https://github.com/example/commerce/issues/9",
    }),
    fetchIssueComments: async () => comments,
    createAuditComment: vi.fn(async (_target: unknown, text: string) => {
      const item = record(3, text);
      comments.push(item);
      throw new Error("lost response");
    }),
    updateIssueComment: vi.fn(async (id: number, text: string) => (comments[id - 1] = record(id, text))),
  };
  const input = { issue: 9, publish: true };
  const publish = () => publishEvidence(tracker, input, ...inputs());
  expect((await publishEvidence(tracker, { ...input, publish: false }, ...inputs())).status).toBe("preview");
  expect(comments).toHaveLength(2);
  await expect(publish()).rejects.toThrow(/lost response/);
  expect((await publish()).status).toBe("unchanged");
  expect(comments[2].body).toContain("example-dependency");
  comments[2].body += " tampered";
  expect((await publish()).status).toBe("updated");
  expect(tracker.updateIssueComment).toHaveBeenCalledTimes(1);
  expect(tracker.createAuditComment).toHaveBeenCalledTimes(1);
  comments.push(record(4, comments[2].body));
  await expect(publish()).rejects.toThrow(/duplicate/i);
});
it("keeps oversized evidence in a digest-bound private attachment", () => {
  const body = issue + Array.from({ length: 500 }, (_, i) => marker("pkg:" + (i + 1))).join("");
  const args = inputs(undefined, 501);
  const result = buildEvidence(body, ...args);
  expect(result.body.length).toBeLessThan(60000);
  expect(result.archive).toContain("pkg500");
  expect(result.body).toContain(createHash("sha256").update(result.archive!).digest("hex"));
  expect(verifyEvidenceComment(result.body, body, ...args)).toBe(true);
});

it("replays BOS #1334 and #1336 as a partial DOMPurify fix and publishes the unresolved path", () => {
  const report = read("coverage"), input = read("handoff");
  const edit = input.updates[1];
  Object.assign(edit, { package: "dompurify", risk: "security", lockedVersion: "3.5.2", targetVersion: "3.5.3" });
  Object.assign(report.observations[1].findings[0], { package: edit.package, lockedVersion: "3.5.2", targetVersion: "3.5.3" });
  report.lockfiles[1].proof = { baseSha256: "a".repeat(64), candidateSha256: "b".repeat(64), solverVersion: "11.21.3" };
  const vendor = "https://github.com/cure53/DOMPurify/security/advisories/GHSA-hj5m-49xm-fr7v";
  const advisory = report.observations[3];
  advisory.sources.push(vendor);
  advisory.security = [{package: "dompurify", manifest: "assets/package.json", source: vendor, severity: "medium",
    id: "GHSA-hj5m-49xm-fr7v", affectedFrom: "3.4.13", fixedFrom: "3.5.3", fixedUntil: "4.0.0", scanSha256: "c".repeat(64),
    occurrences: [
      { path: "node_modules/dompurify", role: "production", installed: "3.5.2", candidate: "3.5.3" },
      { path: "posthog-js/dist/full.js", role: "bundled", installed: "3.5.0", candidate: "3.5.0" },
    ]}];
  const raw = Buffer.from(JSON.stringify(report));
  input.coverageSha256 = createHash("sha256").update(raw).digest("hex");
  const { body } = buildEvidence(marker(edit.issueKey), Buffer.from(JSON.stringify(input)), raw, repository, baseSha);
  for (const info of ["GHSA-hj5m-49xm-fr7v", "medium", "unfixed-bundled-copy", "posthog-js/dist/full.js", "3.5.0", "Rebuild", "web"])
    expect(body).toContain(info);
  expect(body).not.toContain(vendor);
});
