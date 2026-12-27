import { BugHandoffV1, type BugObservation } from "@prs/contracts";
import { getIssuePullRequestLinks, getIssueTracker } from "./cli-context";
import { contextIssueTool } from "./issue-context-tool";
import { createGitHubClient } from "./github-client";
import { hash } from "./update-lifecycle-plan";

type Report = {
  number: number;
  body: string | null;
  state: string;
  assignees: unknown[];
  pull_request?: unknown;
  issue_dependencies_summary?: { blocked_by: number; blocking: number };
};
type Context = {
  comments: { body: string }[];
  linkedPullRequests: { state: string }[];
  linkedPullRequestsStatus: { status: string };
};

export async function readBugIssues(read: (page: number) => Promise<Report[]>) {
  const issues: Report[] = [];
  for (let page = 1; ; page++) {
    const rows = await read(page);
    if (!Array.isArray(rows)) throw Error("Issue listing unavailable");
    issues.push(...rows.filter((r) => !r.pull_request));
    if (rows.length < 100) return issues;
  }
}

function matches(o: BugObservation, rows: Report[]) {
  return rows.filter(
    (r) => r.number === o.issue || r.body?.includes("<!-- prs:bug:" + o.fingerprint + " -->"),
  );
}

type AuditOptions = { independent?: boolean };
export function auditBug(o: BugObservation, rows: Report[], ctx?: Context, options?: AuditOptions) {
  const candidates = matches(o, rows);
  if (o.source === "monitor" && o.coverage !== "complete") return { action: "investigate" };
  if (!candidates.length && !o.issue) return { action: "create" };
  const issue = candidates[0];
  if (candidates.length !== 1 || (o.issue && o.issue !== issue.number))
    return { action: "hold", reason: "ambiguous-or-missing" };
  if (issue.state !== "open") return { action: "investigate", issue: issue.number };
  if (
    !ctx ||
    ctx.linkedPullRequestsStatus.status !== "available" ||
    ctx.linkedPullRequests.some((p) => p.state !== "closed") ||
    !Array.isArray(issue.assignees) ||
    issue.assignees.length
  )
    return { action: "hold", reason: "existing-or-unknown-work" };
  if (options?.independent) {
    const links = issue.issue_dependencies_summary;
    const dependency = /\b(?:depends? on|blocked by|blocks)\s*:?\s*(?:[\w.-]+\/[\w.-]+)?#\d+/i;
    if (links?.blocked_by !== 0 || links.blocking !== 0 || dependency.test(issue.body ?? "") ||
        ctx.comments.some(c => dependency.test(c.body)))
      return { action: "hold", reason: "dependent-or-unknown" };
  }
  function managed(name: string) {
    const marker = "<!-- prs:issue-" + name + " -->";
    const entries = ctx!.comments.filter((c) => c.body.startsWith(marker));
    if (entries.length !== 1) return;
    const content = entries[0].body.slice(marker.length).trim().replace(/\r\n/g, "\n");
    return content && hash(content);
  }
  const specDigest = managed("spec"),
    planDigest = managed("plan");
  if (!specDigest || !planDigest) return { action: "refine", issue: issue.number };
  const handoff = BugHandoffV1.parse({
    version: 1,
    observation: o,
    issue: issue.number,
    specDigest,
    planDigest,
    evidenceDigest: hash(JSON.stringify(o)),
  });
  return { action: "reuse", handoff, handoffDigest: hash(JSON.stringify(handoff)) };
}

export async function auditLive(cwd: string, o: BugObservation, options?: AuditOptions) {
  const tracker = getIssueTracker(cwd),
    links = getIssuePullRequestLinks(cwd);
  if (
    tracker.type !== "github" ||
    tracker.getRepositoryIdentity().url !== "https://github.com/" + o.repository
  )
    throw Error("Issue tracker mismatch");
  const client = createGitHubClient({ repoRoot: cwd });
  const get = async <T>(path: string): Promise<T> => {
    const response = await client.request("repos/" + o.repository + "/" + path);
    if (!response.ok) throw Error("GitHub read unavailable");
    return response.json() as Promise<T>;
  };
  const tip = async () => (await get<{ object: { sha: string } }>("git/ref/heads/main")).object.sha;
  if ((await tip()) !== o.baseSha) return { action: "hold", reason: "base-drift" };
  const rows = await readBugIssues((page) =>
    get<Report[]>("issues?state=all&sort=created&direction=asc&per_page=100&page=" + page),
  );
  const hits = matches(o, rows);
  if (hits.length !== 1)
    return (await tip()) === o.baseSha ? auditBug(o, rows) : { action: "hold", reason: "base-drift" };
  const c = await contextIssueTool({ issueNumber: hits[0].number, tracker, links });
  const fresh: Report = await get("issues/" + hits[0].number);
  if (
    c.status !== "ready" ||
    c.issue.body !== (hits[0].body ?? "") ||
    fresh.number !== hits[0].number ||
    fresh.pull_request ||
    fresh.body !== hits[0].body ||
    fresh.state !== hits[0].state ||
    !Array.isArray(fresh.assignees) ||
    fresh.assignees.length ||
    (await tip()) !== o.baseSha
  )
    return { action: "hold", reason: "context-changed" };
  // Only the final issue read may attest current dependency counts.
  return auditBug(o, options?.independent ? [fresh] : rows, c, options);
}
