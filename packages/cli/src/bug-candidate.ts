import { BugHandoffV1, type BugHandoff, BugGrant, bugDigest, bugKey, bugSha } from "@prs/contracts";
import { createHash } from "node:crypto";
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

type ProfileEvidence = {
  regression: Regression;
  testPaths: string[];
  testCommand: string[];
  isolated: boolean;
  offline: boolean;
};

// A protected worker replays the new tests on the base. Recompute its ordered,
// length-delimited digest from the committed tree without invoking its command.
function verifyTests(cwd: string, packet: ProfileEvidence, diff: { path: string }[]) {
  const { regression, testPaths, testCommand, isolated, offline } = packet;
  requireProof(
    isolated === true &&
      offline === true &&
      Array.isArray(testCommand) &&
      testCommand.length > 0 &&
      testCommand.every((arg) => typeof arg === "string" && arg.trim() && !arg.includes("\0")) &&
      Array.isArray(testPaths) &&
      testPaths.length > 0 &&
      testPaths.length <= 100 &&
      new Set(testPaths).size === testPaths.length &&
      diff.some((row) => testPaths.includes(row.path)) &&
      diff.some((row) => !testPaths.includes(row.path)),
    "Expected an isolated profile, changed tests and implementation",
  );
  const digest = createHash("sha256");
  for (const path of testPaths) {
    requireProof(
      typeof path === "string" &&
        /^[a-z0-9_.@+-]+(?:\/[a-z0-9_.@+-]+)*$/i.test(path) &&
        !path.split("/").some((part) => [".", "..", ".git"].includes(part.toLowerCase())) &&
        git(cwd, "ls-tree", regression.head, "--", path).startsWith("100644 blob "),
      "Invalid regression test path",
    );
    const bytes = command(cwd, "git", ["cat-file", "blob", regression.head + ":" + path]);
    requireProof(bytes.length > 0, "Empty regression test");
    digest.update(path + "\0" + bytes.length + "\0").update(bytes);
  }
  requireProof(digest.digest("hex") === regression.testDigest, "Regression bytes do not match the candidate");
  return hash(JSON.stringify({ regression, testPaths, testCommand, isolated, offline }));
}

export const closingReference =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:(?:[\w.-]+\/[\w.-]+)?#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)/i;
type Target = { repository: string; branch: string; head: string; baseSha: string; issue: number };
type Publication = { author: string; title: string; body: string };
type Pull = {
  number: number;
  state: string;
  draft: boolean;
  user: { login: string };
  title: string;
  body: string;
  head: { sha: string; ref: string; repo: { full_name: string } };
  base: Pull["head"];
};
export function reconcilePull(rows: Pull[], t: Target, expected: Publication) {
  const p = rows[0];
  requireProof(
    rows.length === 1 &&
      p.state === "open" &&
      p.draft === false &&
      p.base.ref === "main" &&
      p.base.sha === t.baseSha &&
      p.head.sha === t.head &&
      p.head.ref === t.branch &&
      p.head.repo.full_name === t.repository &&
      p.base.repo.full_name === t.repository &&
      p.user.login === expected.author &&
      p.title === expected.title &&
      p.body === expected.body &&
      Number.isSafeInteger(p.number) &&
      p.number > 0,
    "Reconcile existing repair PR",
  );
  return p.number;
}

const repairGrant = BugGrant.extend({ handoffDigest: bugDigest });
export type RepairGrant = ReturnType<typeof repairGrant.parse>;
export type CandidatePacket = ProfileEvidence & {
  handoff: BugHandoff;
  attempt: string;
  publication?: { author: string; body: string };
};

export function validateRepair(cwd: string, state: string, packet: CandidatePacket, scope: RepairGrant) {
  const handoff = BugHandoffV1.parse(packet.handoff),
    { issue, observation } = handoff;
  const { repository, baseSha } = observation;
  const { handoffDigest, ...grant } = repairGrant.parse(scope);
  requireProof(handoffDigest === hash(JSON.stringify(handoff)), "Unapproved repair handoff");
  const { head } = packet.regression;
  const policy = readBugPolicy(cwd, baseSha, repository);
  const origin = git(cwd, "remote", "get-url", "origin");
  requireProof(
    ["git@github.com:" + repository, "https://github.com/" + repository].includes(
      origin.replace(/\.git$/, ""),
    ) &&
      git(cwd, "remote", "get-url", "--push", "--all", "origin") === origin &&
      !git(cwd, "status", "--porcelain") &&
      bugSha.safeParse(head).success &&
      git(cwd, "show", "-s", "--format=%P", head) === baseSha &&
      !closingReference.test(git(cwd, "show", "-s", "--format=%B", head)),
    "Expected one non-closing repair commit on the verified base",
  );
  const diff = decodeChanges(
    command(cwd, "git", [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--ignore-submodules=none",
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
  prepareBugCandidate(packet.regression, baseSha, decision.profile);
  const evidenceDigest = verifyTests(cwd, packet, diff);
  const { attempt } = packet;
  requireProof(typeof attempt === "string" && /^[a-f0-9-]{36}$/.test(attempt), "Invalid claim");
  const claimFile = join(state, "repair." + hash(repository) + "." + attempt + ".claim");
  const claim = readPrivate(cwd, claimFile);
  requireProof(
    claim.attempt === attempt &&
      claim.day === grant.day &&
      claim.binding === handoffDigest &&
      claim.repository === repository &&
      claim.fingerprint === observation.fingerprint &&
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
  return { handoff, grant, handoffDigest, claim, claimFile, result, decide, decision, diff, policy };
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
  const { file, grant: grantFile } = v;
  const packet = readPrivate(cwd, file);
  const readScope = () => repairGrant.parse(readPrivate(cwd, grantFile));
  const { handoff, grant, handoffDigest, claim, claimFile, result, decide, decision } =
    validateRepair(cwd, state, packet, readScope());
  const { observation } = handoff;
  const { target, evidenceDigest } = result;
  const { repository, issue, head, branch, attempt } = target;
  if (!v.publish) return { status: "prepared", ...result };
  requireProof(grant.actions.includes("publish"), "Explicit publish grant required");
  const copy = packet.publication;
  requireProof(
    typeof copy?.author === "string" &&
      /^[a-z0-9][a-z0-9-]*(?:\[bot\])?$/i.test(copy.author) &&
      typeof copy.body === "string" &&
      copy.body.trim() &&
      !closingReference.test(copy.body),
    "Reviewed publication copy and author required",
  );
  const publication = {
    author: copy.author,
    title: "Repair " + observation.fingerprint,
    body:
      copy.body.trim().replace(/\r\n/g, "\n") +
      "\n\nRefs #" +
      issue +
      ".\n\nRegression verified by " +
      decision.profile +
      ". Evidence digest " +
      evidenceDigest +
      ".",
  };
  requireProof(publication.body.length <= 65536, "Publication copy too long");
  const intent = { ...result, publicationDigest: hash(JSON.stringify(publication)) };
  const api = bugGitHub(cwd, repository);
  const endpoint = "pulls?state=all&head=" + encodeURIComponent(repository.split("/")[0] + ":" + branch);
  const pushed = attempt + ".push",
    opened = attempt + ".open",
    published = attempt + ".published";
  const finish = (rows: Pull[], status: "published" | "reconciled") => {
    for (const name of [pushed, opened]) {
      requireProof(
        isDeepStrictEqual(readPrivate(cwd, join(state, name)), intent),
        "Publication intent drift",
      );
    }
    const number = reconcilePull(rows, target, publication);
    const receipt = { ...intent, number };
    if (existsSync(join(state, published))) {
      requireProof(
        isDeepStrictEqual(readPrivate(cwd, join(state, published)), receipt),
        "Published PR drift",
      );
    } else writeIntent(cwd, state, published, receipt);
    return {
      status,
      ...result,
      number,
      target: {
        ...target,
        number,
        author: publication.author,
        area: result.area,
        severity: result.severity,
        evidenceDigest,
      },
    };
  };
  const prior = api(endpoint);
  requireProof(Array.isArray(prior), "Missing PR listing");
  if (prior.length || existsSync(join(state, opened)) || existsSync(join(state, published))) {
    return finish(prior, "reconciled");
  }
  const check = async () => {
    const live = await auditLive(cwd, observation);
    requireProof(
      "handoff" in live &&
        isDeepStrictEqual(live.handoff, handoff) &&
        decide().action === "prepare" &&
        !existsSync(claimFile + ".resolved") &&
        isDeepStrictEqual(readPrivate(cwd, claimFile), claim) &&
        isDeepStrictEqual(readScope(), { ...grant, handoffDigest }) &&
        isDeepStrictEqual(readPrivate(cwd, file), packet),
      "Issue, grant or base changed",
    );
  };
  if (!existsSync(join(state, pushed))) {
    const ref = "refs/heads/" + branch;
    requireProof(!git(cwd, "ls-remote", "origin", ref), "Branch already exists");
    await check();
    writeIntent(cwd, state, pushed, intent);
    // An empty lease requires an absent remote ref, including races after ls-remote.
    git(cwd, "push", "--no-follow-tags", "--force-with-lease=" + ref + ":", "origin", head + ":" + ref);
  }
  await check();
  requireProof(
    isDeepStrictEqual(readPrivate(cwd, join(state, pushed)), intent) &&
      api("git/ref/heads/" + branch).object.sha === head,
    "Reconcile branch intent",
  );
  writeIntent(cwd, state, opened, intent);
  api("pulls", "POST", { base: "main", head: branch, title: publication.title, body: publication.body });
  return finish(api(endpoint), "published");
}
