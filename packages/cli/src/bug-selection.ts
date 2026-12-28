import { BugHandoffV1, BugGrant, type BugHandoff } from "@prs/contracts";
import { isDeepStrictEqual } from "node:util";
import { git } from "./update-lifecycle-edits";
import { auditLive } from "./bug-audit";
import { readBugPolicy, evaluateBugPolicy, policyDay } from "./bug-policy";
import { claimBug, readPrivate } from "./bug-journal";
import { hash } from "./update-lifecycle-plan";

type Ranked = { handoff: { issue: number; observation: { severity: string } }; confirmedAt: string };
type Row = { handoff: BugHandoff; paths: string[]; confirmedAt: string };
export function rankBugs<T extends Ranked>(rows: T[]) {
  const order = ["critical", "high", "medium", "low"];
  return [...rows].sort(
    (a, b) =>
      order.indexOf(a.handoff.observation.severity) - order.indexOf(b.handoff.observation.severity) ||
      Date.parse(a.confirmedAt) - Date.parse(b.confirmedAt) ||
      a.handoff.issue - b.handoff.issue,
  );
}

export async function selectBug(
  cwd: string,
  repository: string,
  input: Row[],
  claim?: { state: string; grant: string },
) {
  if (!Array.isArray(input)) throw Error("Expected candidate list");
  const now = new Date();
  const grant = claim ? BugGrant.parse(readPrivate(cwd, claim.grant)) : null;
  const candidates = input.map(({ handoff, paths, confirmedAt }) => {
    const parsed = BugHandoffV1.parse(handoff);
    if (
      parsed.observation.repository !== repository ||
      !Array.isArray(paths) ||
      !Number.isFinite(Date.parse(confirmedAt)) ||
      Date.parse(confirmedAt) > now.getTime()
    )
      throw Error("Invalid candidate");
    return { handoff: parsed, paths, confirmedAt };
  });
  const tip = git(cwd, "rev-parse", "refs/remotes/origin/main");
  for (const row of rankBugs(candidates)) {
    const { handoff, paths } = row;
    const { observation: o, issue } = handoff;
    if (o.baseSha !== tip) continue;
    const binding = hash(JSON.stringify(handoff));
    if (grant && grant.handoffDigest !== binding) continue;
    const policy = readBugPolicy(cwd, o.baseSha, repository);
    const day = policyDay(now, policy.timeZone);
    const scope = grant ?? {
      repository,
      issue,
      day,
      baseSha: o.baseSha,
      actions: ["prepare"],
      caseReviewed: false,
    };
    const diff = paths.map((path) => ({ path, status: "modified" }));
    const decision = evaluateBugPolicy(policy, scope, { ...o, issue }, diff, now);
    if (decision.action !== "prepare") continue;
    const live = await auditLive(cwd, o);
    if (!("handoff" in live) || !isDeepStrictEqual(live.handoff, handoff)) continue;
    if (!claim) return { status: "selected", issue, profile: decision.profile };
    const current = () =>
      policyDay(new Date(), policy.timeZone) === day &&
      isDeepStrictEqual(BugGrant.parse(readPrivate(cwd, claim.grant)), grant) &&
      git(cwd, "rev-parse", "refs/remotes/origin/main") === tip;
    if (!current()) break;
    const receipt = claimBug(cwd, claim.state, {
      repository,
      day,
      issue,
      fingerprint: o.fingerprint,
      binding,
      dailyLimit: policy.dailyLimit,
    });
    if (receipt.status !== "claimed") return receipt;
    // A drift after reservation consumes the slot until the operator reconciles it.
    const confirmed = await auditLive(cwd, o);
    if (!("handoff" in confirmed) || !isDeepStrictEqual(confirmed.handoff, handoff) || !current())
      return { status: "held", reason: "reconcile", attempt: receipt.attempt };
    return receipt;
  }
  return { status: "held", reason: "no-eligible-candidate" };
}
