import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual as same, parseArgs } from "node:util";
import { bugGitHub, bugJournal, readGrant, trustedBugPolicy } from "./bug-verification";
import { inspectRepair, type MergeTarget } from "./bug-review";
import { requireProof, sha } from "./update-lifecycle-plan";

function landed(target: MergeTarget, api: ReturnType<typeof bugGitHub>) {
  const pull = api("pulls/" + target.number);
  const revision = pull.merge_commit_sha;
  requireProof(pull.number === target.number && pull.merged === true && pull.head.sha === target.head &&
    pull.head.repo.full_name === target.repository && pull.base.repo.full_name === target.repository &&
    pull.base.ref === "main" && typeof revision === "string" && sha.test(revision) &&
    revision !== target.head && revision !== target.baseSha, "Unconfirmed merge");
  const commit = api("git/commits/" + revision);
  requireProof(commit.sha === revision && commit.tree.sha === target.tree && commit.parents.length === 2 &&
    commit.parents[0].sha === target.baseSha && commit.parents[1].sha === target.head,
  "Unexpected merge parents or tree");
  const tip = api("git/ref/heads/main").object.sha;
  requireProof(sha.test(tip), "Invalid main revision");
  if (tip !== revision) {
    const comparison = api("compare/" + revision + "..." + tip);
    requireProof(comparison.status === "ahead" && comparison.merge_base_commit?.sha === revision, "Merge left main");
  }
  return { status: "merged", number: target.number, sha: revision, deployed: false };
}

function run(args: string[], cwd: string, reviewOnly: boolean) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    file: { type: "string" }, "state-dir": { type: "string" }, review: { type: "string" },
    grant: { type: "string" }, execute: { type: "boolean" }, json: { type: "boolean" },
  } });
  const state = values["state-dir"];
  requireProof(values.file && values.review && state && (!reviewOnly || !values.execute) &&
    !!values.execute === !!values.grant && tokens.length === Object.keys(values).length,
  "Expected --file CANDIDATE --state-dir PRIVATE_DIR --review QUALIFICATION [--execute --grant FILE] [--json]");
  const target: MergeTarget = JSON.parse(readFileSync(resolve(cwd, values.file), "utf8"));
  const journal = bugJournal(cwd, state, target, "merge", true);
  let phase = "policy";
  try {
    trustedBugPolicy(cwd, target);
    const api = bugGitHub(cwd, target.repository);
    const reconcile = () => {
      phase = "reconcile";
      const result = landed(target, api);
      const recorded = journal.read("landed");
      if (recorded === undefined) journal.record("landed", result);
      else requireProof(same(recorded, result), "Contradictory merge receipt");
      return result;
    };
    phase = "intent";
    const pending = journal.read("intent");
    if (pending !== undefined) {
      requireProof(same(pending.target, target), "Unexpected pending target");
      return reconcile();
    }
    requireProof(journal.read("landed") === undefined, "Missing merge intent");

    phase = "review";
    const first = inspectRepair(cwd, target, values.review, api);
    if (reviewOnly) {
      journal.record("review-" + randomUUID(), first);
      return { status: "reviewed", ...first };
    }
    phase = "auto-merge-disabled";
    requireProof(first.autoMerge, "Automatic merging disabled");
    if (!values.execute) return { status: "eligible", ...first };

    phase = "merge-grant";
    readGrant(cwd, values.grant!, target, "merge");
    phase = "recheck";
    const second = inspectRepair(cwd, target, values.review, api);
    requireProof(same(first, second), "Review, policy or verification changed");
    readGrant(cwd, values.grant!, target, "merge");
    phase = "submit";
    // A lost response leaves the exclusive intent in place. Retry only reads GitHub.
    journal.record("intent", second);
    const response = api("pulls/" + target.number + "/merge", "PUT", { sha: target.head, merge_method: "merge" });
    requireProof(response?.merged === true, "Unconfirmed merge response");
    return reconcile();
  } catch {
    const result = { status: "held", reason: phase, issue: target.issue, number: target.number };
    journal.record("hold-" + randomUUID(), { ...result, observedAt: new Date().toISOString() });
    return result;
  }
}

export function reviewBug(args: string[], cwd: string) {
  return run(args, cwd, true);
}

export function mergeBug(args: string[], cwd: string) {
  return run(args, cwd, false);
}
