import { BugOutcomeV1, BugOutcomePolicy, BugOutcomeBinding } from "@prs/contracts";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "./update-lifecycle-plan";
import { readPrivate, writeIntent } from "./bug-journal";
import { parseGitHubRepoFromRemote } from "./github-api";

export function recordBugOutcome(previous: unknown, observation: unknown, policy: unknown) {
  const p = BugOutcomeBinding.parse(previous);
  const allowed = BugOutcomePolicy.parse(policy);
  if (observation === null) return { issue: p.issue, state: p.state, action: "wait" as const };
  const o = BugOutcomeV1.parse(observation);
  if (
    o.repository !== p.repository ||
    o.issue !== p.issue ||
    o.fixSha !== p.fixSha ||
    o.fingerprint !== p.fingerprint ||
    o.criterion !== p.criterion ||
    Date.parse(o.start) < Date.parse(p.since) ||
    Date.parse(o.observedAt) > Date.now()
  )
    throw Error("Unbound or stale outcome");
  const key = hash(JSON.stringify([p.repository, p.issue, p.fixSha, Date.parse(o.start), Date.parse(o.end)]));
  const production =
    p.state !== "proposed" && o.source === "monitor" && o.included && o.result !== "rollback";
  function assess() {
    if (p.state === "proposed") return "proposed";
    if (o.source === "monitor") {
      if (o.result === "rollback") return "unverified";
      if (!o.included || o.coverage !== "complete") return "unknown";
    } else if (!allowed.manual.includes(o.method)) return "unknown";
    if (o.result === "fail") return "recurrent";
    if (o.result === "pass") return "verified";
    return production ? "deployed" : "unknown";
  }
  const state = assess();
  const action =
    state === "verified" ? "review-resolution" : state === "recurrent" ? "review-recurrence" : "wait";
  return { key, issue: p.issue, state, action, production, observation: o };
}
export function saveOutcome(cwd: string, dir: string, receipt: ReturnType<typeof recordBugOutcome>) {
  if (!receipt.key) throw Error("Missing observation");
  const name = "outcome." + receipt.key + ".json";
  try {
    writeIntent(cwd, dir, name, receipt);
    return "recorded";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  if (!isDeepStrictEqual(readPrivate(cwd, join(dir, name)), receipt))
    throw Error("Conflicting interval, reconcile manually");
  return "replay";
}

export function outcomeBug(flags: string[], cwd: string) {
  const { values: v, tokens } = parseArgs({
    args: flags,
    tokens: true,
    options: {
      file: { type: "string" },
      previous: { type: "string" },
      policy: { type: "string" },
      "state-dir": { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (!v.file || !v.json || tokens.length !== Object.keys(v).length)
    throw Error("Expected --file OBSERVATION --json");
  const state = v["state-dir"];
  const { owner, repo } = parseGitHubRepoFromRemote(cwd);
  const data = state ? readPrivate(cwd, v.file) : JSON.parse(readFileSync(v.file, "utf8"));
  const o = BugOutcomeV1.parse(data);
  if (o.repository !== owner + "/" + repo) throw Error("Outcome repository mismatch");
  if (!state && !v.previous && !v.policy)
    return { status: "valid", kind: "outcome", issue: o.issue, action: "wait" };
  if (!v.previous || !v.policy) throw Error("Expected external binding and policy");
  const receipt = recordBugOutcome(readPrivate(cwd, v.previous), o, readPrivate(cwd, v.policy));
  const status = state ? saveOutcome(cwd, state, receipt) : "preview";
  return { ...receipt, status, ...(status === "replay" ? { action: "wait" } : {}) };
}
