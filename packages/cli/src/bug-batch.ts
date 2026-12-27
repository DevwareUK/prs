import { bugDigest } from "@prs/contracts";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same, parseArgs } from "node:util";
import { closingReference, reconcilePull } from "./bug-candidate";
import { composeLocalRepairs, composeRepairs, type RepairComposition } from "./bug-composition";
import { readPrivate, writeIntent } from "./bug-journal";
import { readBugPolicy } from "./bug-policy";
import { bugGitHub, checkRepairOrigin, liveRepair, trustedVerification } from "./bug-verification";
import { verifyCandidateChecks } from "./pr-verification";
import { git } from "./update-lifecycle-edits";
import { hash, requireProof, verificationPins } from "./update-lifecycle-plan";

type Copy = { author: string; body: string };
type Batch = RepairComposition & { branch: string; author: string };
type Published = Batch & { number: number };

function batchPolicy(cwd: string, { baseSha, repository }: Batch) {
  const policy = readBugPolicy(cwd, baseSha, repository);
  const pins = trustedVerification(policy);
  verificationPins(pins);
  requireProof(policy.enabled && policy.autoMerge === false, "Expected an enabled PR-only repair policy");
  requireProof(new Set(pins.requiredChecks).size === pins.requiredChecks.length, "Duplicate required checks");
  return { pins, reviewers: policy.reviewers };
}

function proposal(composition: RepairComposition, copy: Copy) {
  const { author, body } = copy;
  requireProof(
    same(copy, { author, body }) && typeof author === "string" &&
      /^[a-z0-9][a-z0-9-]*(?:\[bot\])?$/i.test(author) &&
      typeof body === "string" && body.trim() && !closingReference.test(body),
    "Reviewed non-closing batch copy and author required",
  );
  const { members, day } = composition;
  const publication = {
    author,
    title: "Repair batch for " + day,
    body: body.trim().replace(/\r\n/g, "\n") + "\n\n" +
      members.map(({ issue }) => "Refs #" + issue + ".").join("\n"),
  };
  requireProof(publication.body.length <= 65536, "Publication copy too long");
  const digest = hash(JSON.stringify({ composition, publication }));
  const batch = { ...composition, digest, branch: "repair/batch-" + digest, author };
  return { batch, publication };
}

function journal(cwd: string, state: string, digest: string) {
  bugDigest.parse(digest);
  const prefix = "batch." + digest + ".";
  const has = (name: string) => existsSync(join(state, name));
  const read = (name: string) => readPrivate(cwd, join(state, name));
  const write = (name: string, data: object) => writeIntent(cwd, state, name, data);
  return {
    has: (phase: string) => has(prefix + phase),
    read: (phase: string) => read(prefix + phase),
    write: (phase: string, data: object) => write(prefix + phase, data),
    // The single-issue publisher requires exclusive creation of this very same .push
    // file and an exact match on resume. Reserve *all* members before the batch push.
    members(batch: Batch, mode: "read" | "preflight" | "reserve" = "read") {
      const intent = { batch: digest };
      const pending: string[] = [];
      for (const { attempt, issue } of batch.members) {
        const name = attempt + ".push";
        requireProof(!has(attempt + ".open") && !has(attempt + ".published"), "Individual PR exists for #" + issue);
        if (mode === "read") requireProof(same(read(name), intent), "Repair claim already consumed for #" + issue);
        else {
          requireProof(!has(name), "Repair claim already consumed for #" + issue);
          if (mode === "reserve") pending.push(name);
        }
      }
      // Check for known conflicts before consuming any new claim. Acquire in stable
      // order so concurrent publishers of the same set compete for the same file.
      for (const name of pending.sort()) write(name, intent);
    },
  };
}

// Keep an append-only sequence. Every competing publisher must exclusively create
// the same next file, even when the proposed batches have no claims in common.
function dailyReservation(cwd: string, state: string, batch: Batch, api: ReturnType<typeof bugGitHub>, reserve = false) {
  const { repository, day } = batch;
  const prefix = "batch-day." + hash(repository.toLowerCase()) + "." + day + ".";
  const count = readdirSync(state).filter(name => name.startsWith(prefix)).length;
  for (let i = 0; i < count; i++) {
    const previous: Batch = readPrivate(cwd, join(state, prefix + i));
    if (previous.digest === batch.digest) {
      requireProof(!reserve && i === count - 1 && same(previous, batch), "Partial or superseded daily batch");
      return;
    }
    requireProof(previous.repository === repository && previous.day === day,
      "Conflicting daily batch reservation");
    const records = journal(cwd, state, previous.digest);
    requireProof(records.has("published"), "Reconcile the pending daily batch");
    const { number, ...published } = records.read("published");
    const intent = records.read("open");
    requireProof(Number.isSafeInteger(number) && number > 0 && same(published, previous) &&
      same(intent.batch, previous) && same(intent, records.read("push")), "Inconsistent daily batch receipts");
    records.members(previous);
    const pr = api("pulls/" + number);
    requireProof(pr.number === number && pr.state === "closed" && pr.merged === false && pr.merged_at === null &&
      pr.head?.repo?.full_name === repository && pr.head.ref === previous.branch && pr.head.sha === previous.head &&
      pr.base?.repo?.full_name === repository && pr.base.ref === "main" && pr.base.sha === previous.baseSha &&
      pr.user?.login === previous.author && pr.title === intent.publication.title && pr.body === intent.publication.body,
      "Previous daily batch must be confirmed closed without merge");
    for (const { issue, attempt, claimDigest } of previous.members) {
      const path = join(state, "repair." + hash(repository) + "." + attempt + ".claim");
      const claim = readPrivate(cwd, path);
      requireProof(claim.repository === repository && claim.day === day && claim.issue === issue &&
        claim.attempt === attempt && hash(JSON.stringify(claim)) === claimDigest &&
        existsSync(path + ".resolved") && readPrivate(cwd, path + ".resolved").attempt === attempt &&
        batch.members.every(member => member.attempt !== attempt), "Unresolved prior claim for #" + issue);
    }
  }
  requireProof(reserve, "Missing daily batch reservation");
  writeIntent(cwd, state, prefix + count, batch);
}

export async function batchBug(args: string[], cwd: string) {
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    file: { type: "string" }, grant: { type: "string" }, "state-dir": { type: "string" },
    publish: { type: "boolean" }, json: { type: "boolean" },
  } });
  const state = v["state-dir"], file = v.file, grantFile = v.grant;
  requireProof(file && grantFile && state && v.json && tokens.length === Object.keys(v).length,
    "Expected --file MANIFEST --grant FILE --state-dir DIR [--publish] --json");
  const manifest = readPrivate(cwd, file), scope = readPrivate(cwd, grantFile);
  const { packets, publication: copy } = manifest, { grants, approval } = scope;
  requireProof(same(manifest, { version: 1, packets, publication: copy }) && Array.isArray(packets) &&
    same(scope, { version: 1, grants, ...(approval === undefined ? {} : { approval }) }) && Array.isArray(grants),
    "Invalid batch manifest or grant");

  // Reconciliation cannot repeat the pre-publication audit, which excludes linked PRs.
  const compose = () => composeRepairs(cwd, state, packets, grants);
  const composition = v.publish ? composeLocalRepairs(cwd, state, packets, grants) : await compose();
  const { batch, publication } = proposal(composition, copy);
  const { digest, branch, author, baseSha, repository, head } = batch;
  const { reviewers } = batchPolicy(cwd, batch);
  if (!v.publish) return { status: "prepared", ...batch, publication };
  const reviewer = approval?.reviewer;
  requireProof(same(approval, { digest, reviewer }) && typeof reviewer === "string" &&
    /^[a-z0-9][a-z0-9-]*$/i.test(reviewer) && reviewer.toLowerCase() !== author.toLowerCase() &&
    reviewers.some(login => login.toLowerCase() === reviewer.toLowerCase()),
    "Independent batch approval required");

  const records = journal(cwd, state, digest);
  const intent = { batch, publication, reviewer };
  const api = bugGitHub(cwd, repository);
  const list = () => {
    const rows = api("pulls?state=all&head=" + encodeURIComponent(repository.split("/")[0] + ":" + branch));
    requireProof(Array.isArray(rows), "Missing PR listing");
    return rows;
  };
  const current = () => {
    requireProof(api("git/ref/heads/main").object.sha === baseSha, "Batch base changed");
    requireProof(same(readPrivate(cwd, grantFile), scope) && same(readPrivate(cwd, file), manifest),
      "Batch grant or packet changed");
  };
  const pushed = () => {
    dailyReservation(cwd, state, batch, api);
    records.members(batch);
    requireProof(same(records.read("push"), intent) && api("git/ref/heads/" + branch).object.sha === head,
      "Batch push intent or branch changed");
    current();
  };
  const finish = (rows: ReturnType<typeof list>, status: "published" | "reconciled") => {
    pushed();
    requireProof(same(records.read("open"), intent), "Batch opening intent changed");
    const target = { ...batch, number: reconcilePull(rows, batch, publication) };
    if (records.has("published")) requireProof(same(records.read("published"), target), "Batch PR changed");
    else records.write("published", target);
    return { status, target };
  };
  const prior = list();
  if (prior.length || records.has("open") || records.has("published")) return finish(prior, "reconciled");

  if (!records.has("push")) {
    const ref = "refs/heads/" + branch;
    requireProof(!git(cwd, "ls-remote", "origin", ref), "Batch branch already exists");
    requireProof(same(await compose(), composition), "Batch composition changed");
    current();
    records.members(batch, "preflight");
    dailyReservation(cwd, state, batch, api, true);
    current();
    records.members(batch, "reserve");
    records.write("push", intent);
    git(cwd, "push", "--no-follow-tags", "--force-with-lease=" + ref + ":", "origin", head + ":" + ref);
  }
  requireProof(same(await compose(), composition), "Batch composition changed");
  pushed();
  requireProof(!list().length, "Batch PR appeared during publication");
  records.write("open", intent);
  api("pulls", "POST", { base: "main", head: branch, title: publication.title, body: publication.body });
  return finish(list(), "published");
}

export function verifyBugBatch(args: string[], cwd: string) {
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    file: { type: "string" }, "state-dir": { type: "string" }, json: { type: "boolean" },
  } });
  const state = v["state-dir"];
  requireProof(v.file && state && v.json && tokens.length === Object.keys(v).length,
    "Expected --file TARGET --state-dir DIR --json");
  const target: Published = readPrivate(cwd, v.file);
  const { number, ...batch } = target;
  const records = journal(cwd, state, batch.digest);
  const intent = records.read("open");
  requireProof(same(records.read("published"), target) && same(records.read("push"), intent) &&
    same(intent.batch, batch), "Unbound batch target");
  records.members(batch);
  checkRepairOrigin(cwd, batch.repository);
  const { pins } = batchPolicy(cwd, batch);
  const api = bugGitHub(cwd, batch.repository);
  dailyReservation(cwd, state, batch, api);
  const { live, pr } = liveRepair(target, api);
  requireProof(reconcilePull([pr], batch, intent.publication) === number, "Batch publication changed");
  return { status: "verified", target, attempt: verifyCandidateChecks(target, pins, live) };
}
