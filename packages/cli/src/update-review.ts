import { riskHold } from "./update-security";
import { requireProof, type Plan, type Policy } from "./update-lifecycle-plan";
import type { Candidate, Live } from "./update-lifecycle-run";

export type ReviewCredentials = { token?: string; repository?: string; login?: string };

// Consume the private launch environment before even the repo-root Git probe.
// The token must never reach the configured GitHub CLI, Git or package managers.
export function takeReviewCredentials(): ReviewCredentials {
  const { PRS_REVIEW_TOKEN: token, PRS_REVIEW_REPOSITORY: repository, PRS_REVIEW_LOGIN: login } = process.env;
  delete process.env.PRS_REVIEW_TOKEN;
  return { token, repository, login };
}

export function reviewer(plan: Plan, candidate: Candidate, auth: ReviewCredentials) {
  const { policy, updates } = plan;
  const { token, login, repository } = auth;
  requireProof(
    token &&
      // Installation tokens are opaque. Accept RFC 6750 section 2.1 bearer syntax after the GitHub prefix.
      /^ghs_[A-Za-z0-9._~+/-]+=*$/.test(token) &&
      repository === policy.repository &&
      login &&
      /^[a-z0-9][a-z0-9-]*\[bot\]$/.test(login) &&
      policy.reviewers.length === 1 &&
      policy.reviewers[0] === login &&
      candidate.author &&
      candidate.author.toLowerCase() !== login &&
      policy.checkApp.toLowerCase() + "[bot]" !== login &&
      policy.requiredChecks.length === 2,
    "Expected a dedicated independent review App and two required checks",
  );
  requireProof(
    updates.every(
      (edit) =>
        !riskHold(edit, edit.security) &&
        (edit.risk !== "security" || (edit.proof && plan.securityBatch?.tree === candidate.tree)) &&
        ["npm", "composer"].includes(edit.ecosystem) && !Object.hasOwn(policy.exceptions, edit.package),
    ),
    "Automatic review supports only verified lock updates without exceptions",
  );
  return {
    login,
    async submit() {
      try {
        const response = await fetch(
          "https://api.github.com/repos/" + repository + "/pulls/" + candidate.number + "/reviews",
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(30000),
            headers: {
              Authorization: "Bearer " + token,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "User-Agent": "prs-update-review",
            },
            body: JSON.stringify({ commit_id: candidate.head, event: "APPROVE" }),
          },
        );
        if (response.status !== 200) throw Error();
        return (await response.json()) as Live["reviews"][number];
      } catch {
        throw Error("Uncertain review write. Reconcile the retained intent with GitHub.");
      }
    },
  };
}

export function approvedReviewId(policy: Policy, candidate: Candidate, review: Live["reviews"][number]) {
  const submitted = Date.parse(review?.submitted_at);
  const now = Date.now();
  requireProof(
    Number.isSafeInteger(review?.id) &&
      review.id! > 0 &&
      policy.reviewers.length === 1 &&
      review.user?.login === policy.reviewers[0] &&
      review.commit_id === candidate.head &&
      review.state === "APPROVED" &&
      submitted <= now &&
      now - submitted <= policy.maxAgeSeconds * 1000,
    "Unexpected approval receipt",
  );
  return review.id!;
}
