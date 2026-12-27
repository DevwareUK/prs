import { isDeepStrictEqual as same } from "node:util";
import { git } from "./update-lifecycle-edits";
import { hash, requireProof } from "./update-lifecycle-plan";
import { type BugTarget, type bugGitHub, liveRepair, readPrivateJson, trustedBugPolicy, trustedVerification } from "./bug-verification";
import { verifyCandidateChecks } from "./pr-verification";

export type MergeTarget = BugTarget & { area: string; severity: "low"; evidenceDigest: string };
type Api = ReturnType<typeof bugGitHub>;
type Scope = { risk: string; profile: string; paths: string[] };
type Review = { id: number; user: { login: string; type: string }; state: string; commit_id: string; submitted_at: string };

function matches(file: string, pattern: string) {
  return pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : file === pattern;
}

// Compare complete Git trees rather than a truncated patch or the current working directory.
// Report renames as delete/add, which puts them outside the automated merge profile.
function reviewDiff(cwd: string, target: MergeTarget, area: Scope, denied: string[]) {
  requireProof(area?.risk === "low" && area.profile && Array.isArray(area.paths) && Array.isArray(denied) &&
    target.severity === "low" && /^[a-f0-9]{64}$/.test(target.evidenceDigest), "Unqualified risk or evidence");
  requireProof(git(cwd, "rev-parse", target.head + "^{tree}") === target.tree, "Wrong local PR tree");
  const raw = git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "--no-abbrev",
    "-z", target.baseSha, target.head, "--");
  const fields = raw.split("\0");
  requireProof(fields.pop() === "" && fields.length > 0 && fields.length % 2 === 0, "Incomplete repair diff");
  for (let i = 0; i < fields.length; i += 2) {
    const header = fields[i], path = fields[i + 1];
    requireProof(/^:(?:100644|000000) 100644 [a-f0-9]{40} [a-f0-9]{40} [MA]$/.test(header) &&
      /^[a-z0-9_.@+-]+(?:\/[a-z0-9_.@+-]+)*$/i.test(path) &&
      !path.split("/").some(part => [".","..",".git",".github",".prs"].includes(part.toLowerCase())) &&
      !denied.some(rule => matches(path, rule)) && area.paths.some(rule => matches(path, rule)),
    "Repair exceeds permitted paths or modes");
  }
  return hash(raw);
}

function applicationApproval(
  target: MergeTarget, approval: any, reviews: Review[], reviewers: string[], excluded: string[], maxAge: number,
) {
  const { action, expiresAt, reviewer, reviewId, behaviourApproved, reproductionApproved,
    diffApproved, botQualified, ...scope } = approval;
  requireProof(action === "review" && same(scope, target) && typeof expiresAt === "string" &&
    Date.parse(expiresAt) > Date.now() && behaviourApproved === true &&
    reproductionApproved === true && diffApproved === true && Number.isSafeInteger(reviewId) &&
    typeof reviewer === "string" && reviewer.length, "Invalid review qualification");
  const login = reviewer.toLowerCase();
  requireProof(login !== target.author.toLowerCase() && reviewers.some(r => r.toLowerCase() === login) &&
    !excluded.some(r => r.toLowerCase() === login), "Untrusted review identity");
  const latest = new Map<string, Review>();
  requireProof(Array.isArray(reviews) && reviews.length < 100, "Incomplete review history");
  for (const entry of reviews) {
    if (entry.state !== "COMMENTED" && entry.state !== "PENDING") latest.set(entry.user.login.toLowerCase(), entry);
  }
  const review = latest.get(login);
  requireProof(review && review.id === reviewId && review.state === "APPROVED" &&
    review.commit_id === target.head && ![...latest.values()].some(r => r.state === "CHANGES_REQUESTED") &&
    (review.user.type === "User" && !login.endsWith("[bot]") ||
      review.user.type === "Bot" && login.endsWith("[bot]") && botQualified === true),
    "Missing independent review");
  const elapsed = Date.now() - Date.parse(review.submitted_at);
  requireProof(elapsed >= 0 && elapsed <= maxAge * 1000, "Stale review");
  return { login, reviewId, submittedAt: review.submitted_at, expiresAt };
}

function confirmThreads(api: Api, target: MergeTarget) {
  const [owner, repo] = target.repository.split("/");
  const query = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){" +
    "pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}";
  const response = api("graphql", "POST", { query, variables: { owner, repo, number: target.number } });
  const threads = response.data.repository.pullRequest.reviewThreads;
  requireProof(!response.errors && threads.pageInfo.hasNextPage === false &&
    threads.nodes.every((t: any) => t.isResolved === true), "Unresolved or incomplete review threads");
}

export function inspectRepair(cwd: string, target: MergeTarget, reviewPath: string, api: Api) {
  const policy = trustedBugPolicy(cwd, target);
  const pins = trustedVerification(policy);
  requireProof(Object.hasOwn(policy.areas,target.area), "Unknown repair area");
  const diffDigest = reviewDiff(cwd, target, policy.areas[target.area], policy.deniedPaths);
  const file = ".prs/update-policy.json";
  const tracked = git(cwd, "ls-tree", target.baseSha, "--", file);
  requireProof(!tracked || /^100644 blob /.test(tracked), "Unsupported maintenance policy");
  const excluded = tracked ? JSON.parse(git(cwd, "show", target.baseSha + ":" + file)).reviewers : [];
  requireProof(Array.isArray(excluded), "Missing maintenance reviewer exclusions");
  const reviews = api("pulls/" + target.number + "/reviews?per_page=100");
  const approval = applicationApproval(target, readPrivateJson(cwd, reviewPath), reviews, policy.reviewers,
    [...excluded, pins.checkApp + "[bot]"], pins.maxAgeSeconds);

  confirmThreads(api, target);
  const protection = api("branches/main/protection");
  const required = protection.required_status_checks;
  const rules = protection.required_pull_request_reviews;
  requireProof(required?.strict === true && protection.enforce_admins?.enabled === true &&
    protection.required_conversation_resolution?.enabled === true && rules?.dismiss_stale_reviews === true &&
    rules.required_approving_review_count >= 1, "Insufficient branch protection");
  const { live, pr } = liveRepair(target, api);
  const attempt = verifyCandidateChecks(target, pins, live);
  for (const name of pins.requiredChecks) {
    const app = live.checks.find(c => c.name === name && c.app?.slug === pins.checkApp)?.app;
    const appId = app && "id" in app ? app.id : null;
    requireProof(typeof appId === "number" && Number.isSafeInteger(appId) && appId > 0 &&
      required.checks.some((c: any) => c.context === name && c.app_id === appId),
    "Required check not protected by its issuer");
  }
  requireProof(pr.mergeable === true && pr.mergeable_state === "clean", "PR mergeability unknown or blocked");
  return { target, attempt, approval, diffDigest, autoMerge: policy.autoMerge === true };
}
