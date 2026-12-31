import { createHash } from "node:crypto";
import type { IssueTracker } from "./issue-tracker";
import { validateUpdateHandoff } from "./update-handoff";
import { validateReleaseCoverage } from "./release-coverage";

const marker = "<!-- prs:update-evidence -->";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const compact = (data: unknown) => JSON.stringify(data);
const table = (name: string, data: unknown) =>
  [
    "<details><summary>" + name + "</summary>",
    "",
    "```json",
    JSON.stringify(data, null, 2),
    "```",
    "",
    "</details>",
  ].join("\n");

// Only structured identifiers are suitable for issue publication. Registry URLs,
// environment observations, human notes, exception text and result paths stay local.
function severity(value: string) {
  identifier(value.replaceAll(" ", "_"));
  return value;
}
function identifier(value: string) {
  if (
    !/^@?[a-zA-Z0-9_./:+-]{1,240}$/.test(value) ||
    /^(?:\/|\.\.\/)|:\/\/|(?:gh[pousr]_|github_pat_|AKIA|xox[bpar]-)/i.test(value)
  ) {
    throw new Error("Unsafe update identifier. Review evidence before publishing.");
  }
  return value;
}
export function buildEvidence(
  issueBody: string,
  handoff: Buffer,
  coverage: Buffer,
  repository: string,
  baseSha: string,
) {
  const keys = [...issueBody.matchAll(/<!-- prs:update-audit:([a-zA-Z0-9][a-zA-Z0-9._:/-]*) -->/g)].map(
    (match) => match[1],
  );
  if (!keys.length || new Set(keys).size !== keys.length) throw new Error("Missing or duplicate issue keys");
  const result = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, { repository, baseSha });
  const report = validateReleaseCoverage(JSON.parse(coverage.toString()));
  const proposals = [...result.groups.flatMap((g) => g.updates), ...result.held]
    .sort((a, b) => (a.issueKey < b.issueKey ? -1 : 1));
  const selected = proposals.filter((row) => keys.includes(row.issueKey));
  if (selected.length !== keys.length) throw new Error("Issue keys do not match the validated handoff");
  const reasons = new Map(result.held.map((row) => [row.issueKey, row.reasons]));
  const updates = selected.map((row) => ({
    issueKey: identifier(row.issueKey),
    ecosystem: identifier(row.ecosystem),
    path: identifier(row.path),
    package: identifier(row.package),
    lockedVersion: identifier(row.lockedVersion),
    targetVersion: identifier(row.targetVersion),
    risk: row.risk,
    state: row.state,
    ...((row.risk === "security" || result.security?.[row.issueKey]) && {
      owner: identifier(row.owner),
      detectedAt: result.security?.[row.issueKey]?.detectedAt,
      ...(result.securityBatch && { batchSha256: digest(compact(result.securityBatch)) }),
      advisories: result.security?.[row.issueKey]?.findings.map(f => ({
        id: identifier(f.id), severity: severity(f.severity),
        occurrences: f.occurrences.map(o => ({
          path: identifier(o.path), role: o.role, installed: identifier(o.installed),
          candidate: o.candidate && identifier(o.candidate),
        })),
      })) ?? [],
      nextAction: reasons.get(row.issueKey)?.includes("unfixed-bundled-copy")
        ? "Rebuild or replace the bundled copy and rescan the candidate."
        : reasons.has(row.issueKey) ? "Resolve the hold and repeat the advisory and candidate checks."
        : "Verify the signed batch, independent review and merge. Confirm deployment separately.",
    }),
    exclusions: row.exclusions.length,
    held: reasons.get(row.issueKey) ?? [],
  }));
  const locks = report.lockfiles.filter((lock) =>
    selected.some((u) => u.path === lock.path && u.ecosystem === lock.ecosystem),
  );
  const scoped = locks.some((lock) => lock.proof !== undefined);
  const affected = proposals.filter((p) =>
    locks.some((lock) => lock.path === p.path && lock.ecosystem === p.ecosystem));
  const scopes = locks
    .map((lock) => ({
      ecosystem: identifier(lock.ecosystem),
      path: identifier(lock.path),
      packages: lock.packageCount,
      releasesChecked: lock.checkedCount,
      releaseGaps: lock.gaps.length,
      advisoryChecks: report.advisories
        .filter((a) => a.ecosystem === lock.ecosystem && a.path === lock.path)
        .map((a) => ({ checked: a.checkedCount, gaps: a.gaps.length })),
    }))
    .sort((a, b) => compact(a).localeCompare(compact(b), "en"));
  const identity = { version: 1, repository, baseSha };
  const extracts = {
    coverage: {
      ...identity,
      ...(scoped && { receiptSha256: result.coverageSha256 }),
      inventoryGaps: report.inventoryGaps.length,
      scopes,
    },
    handoff: {
      ...identity,
      ...(scoped && {
        proposalsSha256: digest(JSON.stringify(affected, (key, value) => key === "reasons" ? undefined : value)),
      }),
      updates,
    },
  };
  const hashes = ["coverage", "handoff"].map(
    (key, i) => "- " + key + " SHA-256: `" + digest(compact(i ? extracts.handoff : extracts.coverage)) + "`",
  );
  const lines = [
    marker,
    "## Dependency audit evidence",
    "",
    "Audited `" + repository + "` at `" + baseSha + "`.",
    updates.length +
      " proposed · " +
      updates.filter((u) => u.held.length).length +
      " held · " +
      scopes.length +
      " inspected scopes · " +
      report.inventoryGaps.length +
      " inventory gaps",
    "",
    "| Package | Current | Proposed | Audit result |",
    "|---|---|---|---|",
    ...updates
      .slice(0, 15)
      .map(
        (row) =>
          "| `" +
          row.package +
          "` | `" +
          row.lockedVersion +
          "` | `" +
          row.targetVersion +
          "` | " +
          (row.held.join(", ") || row.risk) +
          " |",
      ),
    ...(updates.length > 15 ? ["", "See the extracts for all " + updates.length + " proposals."] : []),
    "",
    "Checksums cover compact, issue-specific JSON extracts. Raw receipts stay private. This record confers no merge or deployment authority.",
    ...hashes,
    "",
  ];
  const body = [
    ...lines,
    table("Release and advisory coverage", extracts.coverage),
    "",
    table("Update proposals", extracts.handoff),
  ].join("\n");
  if (Buffer.byteLength(body) < 60000) return { body };
  const archive = compact(extracts);
  const name = digest(archive) + ".json";
  const url = "https://github.com/" + repository + "/releases/download/prs-audit-evidence/" + name;
  return {
    body: [...lines, "[Download sanitised JSON](" + url + ") · SHA-256 `" + digest(archive) + "`"].join("\n"),
    archive,
    name,
  };
}

export function verifyEvidenceComment(body: string, ...args: Parameters<typeof buildEvidence>): boolean {
  try {
    return body.trim() === buildEvidence(...args).body;
  } catch {
    return false;
  }
}

type Tracker = Pick<
  IssueTracker,
  | "getRepositoryIdentity"
  | "fetchIssueDetails"
  | "fetchIssueComments"
  | "createAuditComment"
  | "updateIssueComment"
>;
type Options = {
  issue: number;
  publish: boolean;
  checkArchive?: (name: string) => Promise<void>;
  checkBase?: () => Promise<void>;
};
export async function publishEvidence(
  tracker: Tracker,
  options: Options,
  ...args: [Buffer, Buffer, string, string]
) {
  const { issue, publish, checkArchive, checkBase } = options;
  const { owner, name, url } = tracker.getRepositoryIdentity();
  const expected = owner + "/" + name;
  const details = await tracker.fetchIssueDetails(issue);
  if (args[2] !== expected || details.url !== url + "/issues/" + issue)
    throw new Error("Wrong issue or repository");
  const evidence = buildEvidence(details.body, ...args);
  const read = async () => {
    const comments = await tracker.fetchIssueComments(issue);
    for (const role of ["spec", "plan"]) {
      if (comments.filter((c) => c.body.trimStart().startsWith("<!-- prs:issue-" + role + " -->")).length !== 1) {
        throw new Error("Expected exactly one managed " + role + " before evidence publication");
      }
    }
    const existing = comments.filter((c) => c.body.trimStart().startsWith(marker));
    if (existing.length > 1) throw new Error("Duplicate managed update evidence");
    return existing[0];
  };
  const current = await read();
  if (!publish) return { status: "preview", ...evidence };
  if (evidence.name) {
    if (!checkArchive) throw new Error("Missing private evidence archive verifier");
    await checkArchive(evidence.name);
  }
  if (current?.body === evidence.body) return { status: "unchanged", url: current.url };
  await checkBase?.();
  if ((await tracker.fetchIssueDetails(issue)).body !== details.body)
    throw new Error("Issue changed during publication");
  const saved = current
    ? await tracker.updateIssueComment(current.id, evidence.body)
    : await tracker.createAuditComment({ type: "issue", number: issue }, evidence.body);
  const readBack = await read();
  if (!readBack || readBack.id !== saved.id || readBack.body !== evidence.body)
    throw new Error("Unverified evidence publication");
  return { status: current ? "updated" : "created", url: readBack.url };
}
