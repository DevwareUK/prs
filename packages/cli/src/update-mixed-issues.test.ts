import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildEvidence } from "./update-evidence";
import { githubProvider, verifyIssues } from "./update-lifecycle-github";
import { hash, type Plan } from "./update-lifecycle-plan";

const run = vi.hoisted(() => vi.fn());
vi.mock("./github-client", () => ({ createGitHubClient: () => ({ run }) }));

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date("2026-11-27T13:00:00Z"));
});
afterEach(() => {
  run.mockReset();
  vi.useRealTimers();
});

function fixture() {
  const input = JSON.parse(readFileSync("docs/examples/update-handoff.json", "utf8"));
  const coverage = readFileSync("docs/examples/update-coverage.json");
  const { repository, baseSha } = input;
  const eligible = input.updates[0];
  const held = {
    ...eligible,
    issueKey: "composer:phpstan/phpstan-phpunit:2",
    package: "phpstan/phpstan-phpunit",
    lockedVersion: "2.1.3",
    targetVersion: "2.1.4",
    compatibilityEvidence: "Synthetic Packagist compatibility evidence.",
  };
  input.updates.push(held);
  input.coverageSha256 = hash(coverage);
  const handoff = Buffer.from(JSON.stringify(input));
  const plan = {
    policy: { repository, branch: "maintenance/daily", requiredChecks: ["check"] },
    baseSha,
    updates: [eligible],
    held: [{ issueKey: held.issueKey, reasons: ["existing-preparation"] }],
    coverageSha256: hash(coverage),
    handoffSha256: hash(handoff),
  } as Plan;
  const marker = (key: string) => "<!-- prs:update-audit:" + key + " -->";
  const included = marker(eligible.issueKey);
  const excluded = marker(held.issueKey);
  const issue = (number: number, body: string) => ({
    number,
    body,
    comments: [
      "<!-- prs:issue-spec -->",
      "<!-- prs:issue-plan -->",
      buildEvidence(body, handoff, coverage, repository, baseSha).body,
    ].map((body) => ({ body })),
  });
  const verify = (...issues: ReturnType<typeof issue>[]) =>
    verifyIssues(plan, handoff, coverage, (path) =>
      path.startsWith("issues?") ? issues : issues.find((row) => path.startsWith("issues/" + row.number + "/"))!.comments,
    );
  return { issue, verify, included, excluded, plan, handoff, coverage };
}

it("requires the same-lock held marker and its evidence, even if the eligible extract was republished", () => {
  const { issue, verify, included, excluded } = fixture();
  const partial = issue(1, included);
  const other = issue(2, excluded);
  expect(() => verify(partial)).toThrow(/audit issue/);
  expect(verify(partial, other)).toEqual([1]);
  other.comments[2].body += " stale";
  expect(() => verify(partial, other)).toThrow(/evidence/);
  const mixed = issue(1, included + "\n" + excluded);
  expect(verify(mixed)).toEqual([1]);
  expect(() => verify(mixed, other)).toThrow(/audit issue/);
});

it("uses non-closing references and refuses missing or nonzero GitHub closing issue counts on a partial PR", () => {
  const { plan, handoff, coverage } = fixture();
  const { repository } = plan.policy;
  const repo = { full_name: repository };
  const head = "a".repeat(40);
  const candidate = { number: 4, head, repository, baseSha: plan.baseSha, tree: "b".repeat(40), author: "bot", branch: "maintenance/daily" };
  const provider = githubProvider(".", ".", plan, handoff, coverage, () => {});
  let closingIssuesReferences: { totalCount: number } | undefined;
  let body = "", query = "";
  run.mockImplementation((args: string[], _message, input) => {
    const endpoint = args[3].replace("repos/" + repository + "/", "").split("?")[0];
    if (endpoint === "git/ref/heads/main") return JSON.stringify({ object: { sha: plan.baseSha } });
    if (endpoint === "pulls") {
      body = JSON.parse(input).body;
      return "{}";
    }
    if (endpoint === "pulls/4") return JSON.stringify({
      state: "open", number: 4, user: { login: "bot" }, base: { ref: "main", repo, sha: plan.baseSha },
      head: { repo, sha: head, ref: candidate.branch },
    });
    if (endpoint === "git/commits/" + head)
      return JSON.stringify({ sha: head, parents: [{ sha: plan.baseSha }], tree: { sha: candidate.tree } });
    if (endpoint === "commits/" + head + "/check-runs") return '{"total_count":0,"check_runs":[]}';
    if (endpoint === "pulls/4/reviews") return "[[]]";
    if (endpoint === "branches/main/protection/required_status_checks") return '{"strict":true,"contexts":["check"]}';
    if (endpoint === "graphql") {
      query = JSON.parse(input).query;
      const reviewThreads = { pageInfo: { hasNextPage: false }, nodes: [] };
      return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads, closingIssuesReferences } } } });
    }
    throw Error("Unexpected endpoint " + endpoint);
  });
  provider.open([1]);
  expect(body).toContain("Refs #1");
  expect(body).not.toMatch(/(?:clos|resolv|fix)\w* #1|phpstan/i);
  expect(() => provider.live(candidate)).toThrow(/clos/i);
  closingIssuesReferences = { totalCount: 1 };
  expect(() => provider.live(candidate)).toThrow(/clos/i);
  closingIssuesReferences = { totalCount: 0 };
  expect(provider.live(candidate).unresolved).toBe(false);
  expect(query).toContain("closingIssuesReferences");
});

it("binds scoped evidence to the full private receipt and sorted issue proposals without exposing their contents", () => {
  const { plan, handoff, coverage, included, excluded } = fixture();
  const report = JSON.parse(coverage.toString());
  const input = JSON.parse(handoff.toString());
  const proof = {
    baseSha256: "a".repeat(64), candidateSha256: "b".repeat(64),
    solverVersion: "2.11.4", solverSha256: "c".repeat(64),
  };
  report.lockfiles[0].proof = proof;
  const body = excluded + "\n" + included;
  const render = () => {
    const receipt = Buffer.from(JSON.stringify(report));
    input.coverageSha256 = hash(receipt);
    return buildEvidence(body, Buffer.from(JSON.stringify(input)), receipt, plan.policy.repository, plan.baseSha).body;
  };
  const initial = render();
  expect(initial).toContain(hash(JSON.stringify(report)));
  expect(initial).toContain(hash(JSON.stringify([input.updates[0], input.updates[2]])));
  expect(initial).not.toContain(proof.solverSha256);
  expect(initial).not.toContain(input.updates[2].compatibilityEvidence);
  input.updates[1].owner = "different";
  input.updates.reverse();
  expect(render()).toBe(initial);
  input.updates[0].owner = "different";
  expect(render()).not.toBe(initial);
  input.updates[0].owner = "web";
  proof.candidateSha256 = "f".repeat(64);
  expect(render()).not.toBe(initial);
});

it("invalidates a scoped extract when a separately filed same-lock exception disappears", () => {
  const { plan, handoff, coverage, included } = fixture();
  const report = JSON.parse(coverage.toString());
  report.lockfiles[0].proof = { baseSha256: "a".repeat(64), candidateSha256: "b".repeat(64),
    solverVersion: "2.11.4", solverSha256: "c".repeat(64) };
  const receipt = Buffer.from(JSON.stringify(report));
  const input = JSON.parse(handoff.toString());
  input.coverageSha256 = hash(receipt);
  input.updates[2].exclusions = ["manual"];
  const render = () => buildEvidence(included, Buffer.from(JSON.stringify(input)), receipt,
    plan.policy.repository, plan.baseSha).body;
  const original = render();
  input.updates.pop();
  expect(render()).not.toBe(original);
});

it("binds scoped held keys to their reconciled issue numbers", () => {
  const { issue, verify, included, excluded, plan } = fixture();
  plan.updates[0].proof = {baseSha256:"a".repeat(64),candidateSha256:"b".repeat(64),solverVersion:"2.11.4"};
  const selected = issue(1, included);
  expect(verify(selected, issue(2, excluded))).not.toEqual(verify(selected, issue(3, excluded)));
});

it.each(["open","merged"])("holds an overlapping %s PR for a manual same-lock key", (state) => {
  const { plan, handoff, coverage } = fixture();
  const key = plan.held[0].issueKey;
  const pull = { head: {ref:"other-fix"}, body:"<!-- prs:update-pr:" + key + "@2.1.4 -->", merged_at: "2026-11-27" };
  run.mockImplementation((args:string[]) => args[3].includes("state=open")
    ? JSON.stringify([state === "open" ? [pull] : []])
    : JSON.stringify(state === "merged" ? [pull] : []));
  const provider = githubProvider(".", "", plan, handoff, coverage, () => {});
  expect(() => provider.pulls()).toThrow(/maintenance/);
});
