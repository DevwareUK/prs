import { BugHandoffV1, BugGrant, bugDigest, bugKey, bugSha } from "@prs/contracts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { readPrivate, writeIntent } from "./bug-journal";
import { git, command } from "./update-lifecycle-edits";
import { hash, requireProof } from "./update-lifecycle-plan";
import { auditLive } from "./bug-audit";
import { readBugPolicy, evaluateBugPolicy } from "./bug-policy";
import { bugGitHub } from "./bug-verification";

type Regression = {
  baseSha: string;
  head: string;
  profile: string;
  testDigest: string;
  baseTestDigest: string;
  assertion: string;
  baseResult: string;
  candidateResult: string;
  assertions: number;
  neighboursPassed: boolean;
  buildPassed: boolean;
};

export function prepareBugCandidate(r: Regression, base: string, profile: string) {
  requireProof(
    bugSha.safeParse(base).success &&
      r.baseSha === base &&
      bugSha.safeParse(r.head).success &&
      r.head !== base &&
      r.profile === profile &&
      bugDigest.safeParse(r.testDigest).success &&
      r.testDigest === r.baseTestDigest &&
      bugKey.safeParse(r.assertion).success &&
      r.baseResult === "assertion-failed" &&
      r.candidateResult === "passed" &&
      Number.isSafeInteger(r.assertions) &&
      r.assertions > 0 &&
      r.neighboursPassed === true &&
      r.buildPassed === true,
    "Missing or changed regression evidence",
  );
  return hash(JSON.stringify(r));
}

// --no-renames exposes both paths. Reject removals, executable changes, submodules and symlinks.
export function decodeChanges(raw: string) {
  const fields = raw.split("\0");
  requireProof(fields.pop() === "" && fields.length > 0 && fields.length % 2 === 0, "Incomplete diff");
  const result = [];
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:(100644|000000) 100644 [a-f0-9]+ [a-f0-9]+ ([AM])$/.exec(fields[i]);
    requireProof(match && (match[1] === "000000") === (match[2] === "A"), "Unexpected mode or change");
    result.push({ path: fields[i + 1], status: match[2] === "A" ? "added" : "modified" });
  }
  return result;
}

type Target = { repository: string; branch: string; head: string; baseSha: string; issue: number };
type Pull = {
  number: number;
  state: string;
  body: string;
  head: { sha: string; ref: string; repo: { full_name: string } };
  base: Pull["head"];
};
export function reconcilePull(rows: Pull[], t: Target) {
  const p = rows[0];
  requireProof(
    rows.length === 1 &&
      p.state === "open" &&
      p.base.ref === "main" &&
      p.base.sha === t.baseSha &&
      p.head.sha === t.head &&
      p.head.ref === t.branch &&
      p.head.repo.full_name === t.repository &&
      p.base.repo.full_name === t.repository &&
      p.body.includes("Refs #" + t.issue + ".") &&
      Number.isSafeInteger(p.number),
    "Reconcile existing repair PR",
  );
  return p.number;
}

export async function candidateBug(flags: string[], cwd: string) {
  const { values: v, tokens } = parseArgs({
    args: flags,
    tokens: true,
    options: {
      file: { type: "string" },
      grant: { type: "string" },
      "state-dir": { type: "string" },
      publish: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const state = v["state-dir"];
  requireProof(
    v.file && v.grant && state && v.json && tokens.length === Object.keys(v).length,
    "Expected --file PACKET --grant FILE --state-dir DIR [--publish] --json",
  );
  const packet = readPrivate(cwd, v.file);
  const handoff = BugHandoffV1.parse(packet.handoff),
    { issue, observation } = handoff;
  const { repository, baseSha } = observation;
  const grant = BugGrant.parse(readPrivate(cwd, v.grant));
  const { head } = packet.regression;
  const policy = readBugPolicy(cwd, baseSha, repository);
  const origin = git(cwd, "remote", "get-url", "origin");
  requireProof(
    ["git@github.com:" + repository, "https://github.com/" + repository].includes(
      origin.replace(/\.git$/, ""),
    ) &&
      git(cwd, "remote", "get-url", "--push", "origin") === origin &&
      bugSha.safeParse(head).success &&
      git(cwd, "show", "-s", "--format=%P", head) === baseSha &&
      !/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:\S+\/\S+)?#\d+/i.test(
        git(cwd, "show", "-s", "--format=%B", head),
      ),
    "Expected one non-closing repair commit on the verified base",
  );
  const diff = decodeChanges(
    command(cwd, "git", [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseSha,
      head,
      "--",
    ]).toString(),
  );
  const decide = () => evaluateBugPolicy(policy, grant, { ...observation, issue }, diff);
  const decision = decide();
  requireProof(decision.action === "prepare" && decision.profile, "Repair outside grant or policy");
  const evidenceDigest = prepareBugCandidate(packet.regression, baseSha, decision.profile);
  const { attempt } = packet;
  requireProof(typeof attempt === "string" && /^[a-f0-9-]{36}$/.test(attempt), "Invalid claim");
  const claimFile = join(state, "repair." + hash(repository) + "." + attempt + ".claim");
  const claim = readPrivate(cwd, claimFile);
  requireProof(
    claim.attempt === attempt &&
      claim.day === grant.day &&
      claim.binding === hash(JSON.stringify(handoff)) &&
      claim.issue === issue &&
      !existsSync(claimFile + ".resolved"),
    "Stale or resolved claim",
  );
  const branch = "repair/" + issue + "-" + attempt;
  const target = {
    repository,
    issue,
    attempt,
    branch,
    head,
    baseSha,
    tree: git(cwd, "rev-parse", head + "^{tree}"),
  };
  const result = { target, evidenceDigest, area: observation.area, severity: observation.severity };
  if (!v.publish) return { status: "prepared", ...result };
  const api = bugGitHub(cwd, repository);
  const endpoint = "pulls?state=all&head=" + encodeURIComponent(repository.split("/")[0] + ":" + branch);
  const prior = api(endpoint);
  const opened = attempt + ".open";
  if (prior.length || existsSync(join(state, opened))) {
    requireProof(
      isDeepStrictEqual(readPrivate(cwd, join(state, opened)), result),
      "Existing publication drift",
    );
    return { status: "reconciled", number: reconcilePull(prior, target), ...result };
  }
  const check = async () => {
    const live = await auditLive(cwd, observation);
    requireProof(
      "handoff" in live &&
        isDeepStrictEqual(live.handoff, handoff) &&
        decide().action === "prepare" &&
        !existsSync(claimFile + ".resolved") &&
        isDeepStrictEqual(BugGrant.parse(readPrivate(cwd, v.grant)), grant),
      "Issue, grant or base changed",
    );
  };
  await check();
  const intent = attempt + ".push";
  if (!existsSync(join(state, intent))) {
    requireProof(!git(cwd, "ls-remote", "origin", "refs/heads/" + branch), "Branch already exists");
    writeIntent(cwd, state, intent, result);
    git(cwd, "push", "origin", head + ":refs/heads/" + branch);
  }
  requireProof(
    isDeepStrictEqual(readPrivate(cwd, join(state, intent)), result) &&
      api("git/ref/heads/" + branch).object.sha === head,
    "Reconcile branch intent",
  );
  await check();
  writeIntent(cwd, state, opened, result);
  api("pulls", "POST", {
    base: "main",
    head: branch,
    title: "Repair " + observation.fingerprint,
    body:
      "Refs #" +
      issue +
      ".\n\nRegression verified by " +
      decision.profile +
      ". Evidence digest " +
      evidenceDigest +
      ".",
  });
  const number = reconcilePull(api(endpoint), target);
  writeIntent(cwd, state, attempt + ".published", { ...result, number });
  return { status: "published", number, ...result };
}
