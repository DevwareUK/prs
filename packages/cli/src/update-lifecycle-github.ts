import { verificationRequest } from "./pr-verification";
import { validateUpdateHandoff } from "./update-handoff";
import { createGitHubClient } from "./github-client";
import { verifyEvidenceComment } from "./update-evidence";
import { generateTree } from "./update-lifecycle-edits";
import { requireProof, sha, type Plan } from "./update-lifecycle-plan";
import type { Candidate, Provider } from "./update-lifecycle-run";

export function verifyIssues(plan: Plan, handoff: Buffer, coverage: Buffer, list: (path: string) => any[]) {
  const all = list("issues?state=open&per_page=100").filter((issue) => !issue.pull_request);
  const issues = new Map<number, string>();
  const bindings: [string, number][] = [];
  const references = new Set<number>();
  const eligible = new Set(plan.updates.map((update) => update.issueKey));
  // A republished extract for just the eligible keys cannot account for an
  // exception in the same lock. Verify its issue too, even when filed separately.
  const paths = new Set(plan.updates.map((update) => update.path));
  const validated = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, {
    repository: plan.policy.repository, baseSha: plan.baseSha,
  });
  const affected = [...validated.groups.flatMap((group) => group.updates), ...validated.held]
    .filter((u) => paths.has(u.path));
  const keys = new Set([...eligible, ...affected.map((u) => u.issueKey)]);
  for (const issueKey of keys) {
    const matches = all.filter((issue) => issue.body?.includes("<!-- prs:update-audit:" + issueKey + " -->"));
    requireProof(
      matches.length === 1 && Number.isSafeInteger(matches[0].number),
      "Missing or conflicting audit issue",
    );
    issues.set(matches[0].number, matches[0].body);
    bindings.push([issueKey, matches[0].number]);
    if (eligible.has(issueKey)) references.add(matches[0].number);
  }
  for (const [number, body] of issues) {
    const comments = list("issues/" + number + "/comments?per_page=100");
    const managed = (marker: string) =>
      comments.filter((c) => c.body?.trimStart().startsWith("<!-- prs:" + marker + " -->"));
    const evidence = managed("update-evidence");
    requireProof(
      managed("issue-spec").length === 1 &&
        managed("issue-plan").length === 1 &&
        evidence.length === 1 &&
        verifyEvidenceComment(evidence[0].body, body, handoff, coverage, plan.policy.repository, plan.baseSha),
      "Missing or changed managed issue evidence",
    );
  }
  const numbers = [...references].sort((a, b) => a - b);
  return plan.updates.some((edit) => edit.proof) ? { references: numbers, bindings } : numbers;
}

export function githubProvider(
  cwd: string,
  temp: string,
  plan: Plan,
  handoff: Buffer,
  coverage: Buffer,
  revalidate: () => void,
): Provider {
  const { policy, baseSha, updates } = plan;
  const client = createGitHubClient({ repoRoot: cwd });
  const { repository, requiredChecks } = policy;
  const [owner, repo] = repository.split("/");
  const title = updates.some(u => u.risk === "security") ? "Apply verified dependency security fixes" : "Update audited compatible dependencies";
  const branch = policy.branch + "-" + baseSha.slice(0, 12);
  const prefix = "repos/" + repository + "/";
  function api(path: string, method = "GET", data?: object, paginate = false): any {
    const args = [
      "api",
      "--hostname",
      "github.com",
      path === "graphql" ? path : prefix + path,
      "-X",
      method,
      ...(paginate ? ["--paginate", "--slurp"] : []),
      ...(data ? ["--input", "-"] : []),
    ];
    const result = client.run(args, "Update provider failed", data && JSON.stringify(data));
    return result ? JSON.parse(result) : null;
  }
  function clientUser() {
    const user = JSON.parse(client.run(["api", "user"], "Cannot verify configured GitHub account"));
    requireProof(/^[a-z0-9-]+$/i.test(user.login) && Number.isSafeInteger(user.id), "Unknown update actor");
    return user;
  }
  const list = (path: string): any[] => api(path, "GET", undefined, true).flat();
  const tip = () => api("git/ref/heads/main").object.sha;
  const commit = (id: string) => api("git/commits/" + id);
  const pr = (n: number) => api("pulls/" + n);
  function identify(p: any): Candidate {
    requireProof(
      p.state === "open" &&
        !p.draft &&
        p.base.ref === "main" &&
        p.base.repo.full_name === repository &&
        p.head.repo?.full_name === repository &&
        sha.test(p.head.sha),
      "Closed or unrelated maintenance PR",
    );
    const info = commit(p.head.sha);
    requireProof(
      info.sha === p.head.sha && info.parents.length === 1 && info.parents[0].sha === baseSha,
      "Update parent changed",
    );
    return {
      repository,
      head: p.head.sha,
      baseSha: p.base.sha,
      branch: p.head.ref,
      number: p.number,
      tree: info.tree.sha,
      author: p.user.login,
    };
  }
  function confirm() {
    revalidate();
    requireProof(tip() === baseSha, "Upstream main moved. Re-audit against the current base.");
  }
  return {
    confirm,
    issues: () => verifyIssues(plan, handoff, coverage, list),
    reproduce: () => generateTree(cwd, temp, plan).tree,
    build() {
      // Git data requests use the configured project account for every write.
      // Objects remain unreachable until the create-only branch operation.
      const { tree, files } = generateTree(cwd, temp, plan);
      requireProof(!plan.securityBatch || tree === plan.securityBatch.tree, "Candidate differs from signed security tree");
      const parent = commit(baseSha);
      confirm();
      const written = api("git/trees", "POST", { base_tree: parent.tree.sha, tree: files });
      requireProof(written.sha === tree, "Remote update tree differs from the exact permitted diff");
      const { login, id } = clientUser();
      const actor = {
        name: login,
        email: id + "+" + login + "@users.noreply.github.com",
        date: JSON.parse(coverage.toString()).startedAt,
      };
      confirm();
      const result = api("git/commits", "POST", {
        tree,
        parents: [baseSha],
        author: actor,
        committer: actor,
        message: title,
      });
      requireProof(
        result.tree.sha === tree && result.parents.length === 1 && result.parents[0].sha === baseSha,
        "Update commit differs from the proposed tree",
      );
      return { head: result.sha, tree };
    },
    branchHead() {
      const refs = api("git/matching-refs/heads/" + branch).filter((r: any) => r.ref === "refs/heads/" + branch);
      requireProof(refs.length <= 1, "Ambiguous maintenance branch");
      return refs.length ? refs[0].object.sha : null;
    },
    push(head) {
      confirm();
      api("git/refs", "POST", { ref: "refs/heads/" + branch, sha: head });
    },
    pulls() {
      const paths = new Set(updates.map((edit) => edit.path));
      const audited = validateUpdateHandoff(JSON.parse(handoff.toString()), coverage, {repository, baseSha});
      const related = [...audited.groups.flatMap((group) => group.updates), ...audited.held]
        .filter((edit) => paths.has(edit.path));
      const current = list("pulls?state=open&per_page=100");
      const history = api("pulls?state=closed&sort=updated&direction=desc&per_page=100");
      requireProof(
        !history.some(
          (p: any) =>
            p.head.ref === branch ||
            (p.merged_at &&
              related.some((u) =>
                p.body?.includes("<!-- prs:update-pr:" + u.issueKey + "@" + u.targetVersion + " -->"),
              )),
        ),
        "Closed or recently merged maintenance work requires reconciliation",
      );
      return current
        .filter(
          (p) =>
            p.head.ref === policy.branch ||
            p.head.ref.startsWith(policy.branch + "-") ||
            related.some((u) => p.body?.includes("<!-- prs:update-pr:" + u.issueKey + "@")),
        )
        .map(identify);
    },
    open(issues) {
      confirm();
      const body = [
        "Review the exact head and required checks before merging.",
        "",
        ...issues.map((number) => "Refs #" + number),
        "",
        ...updates.map(
          (u) =>
            "- `" +
            u.package +
            "` " +
            u.lockedVersion +
            " → " +
            u.targetVersion +
            (u.security ? " (security: " + u.security.findings.map(f => f.id + " " + f.severity).join(", ") + ")" : "") +
            " <!-- prs:update-pr:" +
            u.issueKey +
            "@" +
            u.targetVersion +
            " -->",
        ),
      ].join("\n");
      api("pulls", "POST", { head: branch, base: "main", title, body });
    },
    pull: (number) => identify(pr(number)),
    requestReview({ number }, reviewers) {
      // Apps listen for prs-update-verification. GitHub only accepts collaborators here.
      const humans = reviewers.filter((login) => !/\[bot\]$/i.test(login));
      if (!humans.length) return;
      confirm();
      api("pulls/" + number + "/requested_reviewers", "POST", { reviewers: humans });
    },
    requestVerification(candidate) {
      confirm();
      api("dispatches", "POST", verificationRequest(candidate, policy));
    },
    live({ number, head }) {
      const pull = pr(number);
      const identity = identify(pull);
      const { total_count, check_runs } = api("commits/" + head + "/check-runs?per_page=100");
      const reviews = list("pulls/" + number + "/reviews?per_page=100");
      const protection = api("branches/main/protection/required_status_checks");
      requireProof(total_count === check_runs.length, "Incomplete check evidence");
      const query =
        "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){" +
        "pullRequest(number:$number){closingIssuesReferences(first:1){totalCount} " +
        "reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}";
      const response = api("graphql", "POST", { query, variables: { owner, repo, number } });
      requireProof(!response.errors, "Incomplete review evidence");
      const { reviewThreads: threads, closingIssuesReferences } = response.data.repository.pullRequest;
      if (plan.held.length)
        requireProof(closingIssuesReferences?.totalCount === 0, "Cannot close issues with a partial update");
      return {
        ...identity,
        tip: tip(),
        checks: check_runs,
        reviews,
        closed: pull.state !== "open",
        mergeable: pull.mergeable === true && pull.mergeable_state === "clean",
        strict: protection.strict === true && requiredChecks.every((name) => protection.contexts.includes(name)),
        unresolved:
          threads.pageInfo.hasNextPage !== false || threads.nodes.some((t: any) => t.isResolved !== true),
      };
    },
    merge({ number, head }) {
      confirm();
      api("pulls/" + number + "/merge", "PUT", { sha: head, merge_method: "merge" });
    },
    landed({ number, head }) {
      const pull = pr(number);
      if (!pull.merged || pull.head.sha !== head || pull.base.ref !== "main" || !sha.test(pull.merge_commit_sha))
        return null;
      const result = commit(pull.merge_commit_sha);
      requireProof(
        result.parents.length === 2 && result.sha === pull.merge_commit_sha,
        "Unexpected merge strategy",
      );
      const current = tip();
      if (current !== result.sha) {
        const comparison = api("compare/" + result.sha + "..." + current);
        requireProof(
          comparison.status === "ahead" && comparison.merge_base_commit.sha === result.sha,
          "Landed commit is no longer on main",
        );
      }
      return {
        sha: result.sha,
        tree: result.tree.sha,
        baseSha: result.parents[0].sha,
        head: result.parents[1].sha,
      };
    },
  };
}
