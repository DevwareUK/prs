import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { hash, requireProof, sha, verificationPins, type Plan, type Policy } from "./update-lifecycle-plan";
import { approvedReviewId, reviewer, type ReviewCredentials } from "./update-review";

export type Mode = "prepare" | "verify" | "review" | "merge";
type Commit = { head: string; tree: string };
export type Candidate = Commit & {
  repository: string;
  branch: string;
  baseSha: string;
  author: string;
  number: number;
};
export type Live = Candidate & {
  tip: string;
  closed: boolean;
  mergeable: boolean;
  strict: boolean;
  unresolved: boolean;
  checks: {
    name: string;
    head_sha: string;
    external_id?: string | null;
    details_url?: string | null;
    app?: { slug: string };
    status: string;
    conclusion: string;
    completed_at: string;
  }[];
  reviews: { id?: number; user: { login: string }; state: string; commit_id: string; submitted_at: string }[];
};
export type Provider = {
  confirm(): void;
  issues(): number[];
  build(): Commit;
  reproduce(): string;
  branchHead(): string | null;
  push(head: string): void;
  pulls(): Candidate[];
  open(issues: number[]): void;
  pull(number: number): Candidate;
  requestReview(candidate: Candidate, reviewers: string[]): void;
  requestVerification(candidate: Candidate): void;
  live(candidate: Candidate): Live;
  merge(candidate: Candidate): void;
  landed(candidate: Candidate): { sha: string; tree: string; head: string; baseSha: string } | null;
};

// The publisher hashes compact JSON in this exact order and adds a fresh UUID per attempt.
function verificationDigest(policy: Policy, { baseSha, head, tree }: Candidate) {
  const { repository, checkApp: issuer, requiredChecks } = policy;
  return hash(
    JSON.stringify({
      baseSha,
      head,
      tree,
      ...verificationPins(policy),
      repository,
      issuer,
      checks: [...requiredChecks].sort(),
    }),
  );
}

const verificationId = /^[a-f0-9]{64}:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function admit(policy: Policy, candidate: Candidate, live: Live, approvalRequired = true) {
  const now = Date.now();
  const fresh = (time: string) =>
    Date.parse(time) <= now && now - Date.parse(time) <= policy.maxAgeSeconds * 1000;
  requireProof(
    Object.entries(candidate).every(([key, value]) => value === live[key as keyof Candidate]) &&
      live.tip === candidate.baseSha &&
      live.closed === false &&
      live.mergeable === true &&
      live.strict === true &&
      live.unresolved === false,
    "PR, main, protection or conflict drift",
  );
  const expected = verificationDigest(policy, candidate);
  let attempt: { id: string; url: string | null } | undefined;
  for (const name of policy.requiredChecks) {
    const runs = live.checks.filter(
      (c) => c.name === name && c.app?.slug === policy.checkApp && c.head_sha === live.head,
    );
    requireProof(
      runs.length === 1 &&
        runs[0].status === "completed" &&
        runs[0].conclusion === "success" &&
        fresh(runs[0].completed_at),
      "Missing trusted current check " + name,
    );
    const { external_id: id, details_url: url = null } = runs[0];
    requireProof(
      typeof id === "string" &&
        verificationId.test(id) &&
        id.startsWith(expected + ":") &&
        (url === null || typeof url === "string"),
      "Missing or mismatched verification inputs for " + name,
    );
    if (!attempt) attempt = { id, url };
    else requireProof(attempt.id === id && attempt.url === url, "Mixed verification attempts");
  }
  const latest = new Map<string, Live["reviews"][number]>();
  for (const review of live.reviews) {
    if (review.state !== "COMMENTED") latest.set(review.user.login.toLowerCase(), review);
  }
  requireProof(
    ![...latest.values()].some((review) => review.state === "CHANGES_REQUESTED") &&
      (!approvalRequired ||
        [...latest.entries()].some(
          ([login, review]) =>
            login !== live.author.toLowerCase() &&
            policy.reviewers.some((user) => user.toLowerCase() === login) &&
            review.state === "APPROVED" &&
            review.commit_id === live.head &&
            fresh(review.submitted_at),
        )),
    "Missing independent exact-head approval",
  );
  requireProof(attempt, "Missing verification attempt");
  return attempt;
}

// Exclusive, durable intents precede each remote write. An uncertain response
// may only be reconciled by reading the previously bound object or held manually.
function journal(dir: string, baseSha: string) {
  const path = (name: string) => join(dir, baseSha + "." + name + ".json");
  return {
    has: (name: string) => existsSync(path(name)),
    read(name: string) {
      const stat = lstatSync(path(name));
      requireProof(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077), "Unprotected update receipt");
      return JSON.parse(readFileSync(path(name), "utf8"));
    },
    write(name: string, value: unknown) {
      const fd = openSync(path(name), "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(value) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const parent = openSync(dir, "r");
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    },
  };
}

export function executeLifecycle(
  mode: Mode,
  plan: Plan,
  state: string,
  provider: Provider,
  auth: ReviewCredentials = {},
) {
  const { policy, updates, held, baseSha } = plan;
  requireProof(policy.enabled && (mode !== "merge" || policy.autoMerge), "Update operation disabled");
  if (!updates.length) return { status: "unchanged", held };
  const log = journal(state, baseSha);
  const branch = policy.branch + "-" + baseSha.slice(0, 12);
  const binding = hash(JSON.stringify(plan));
  const reconcile = "Unresolved update attempt. Inspect retained receipts and open work.";
  if (!log.has("build")) {
    requireProof(mode === "prepare", "No prepared update");
    provider.confirm();
    const issues = provider.issues();
    requireProof(
      issues.length > 0 && !provider.pulls().length && !provider.branchHead(),
      "Missing issue or existing maintenance work",
    );
    const { head, tree } = provider.build();
    requireProof(sha.test(head) && head !== baseSha && sha.test(tree), "Invalid prepared commit");
    provider.confirm();
    log.write("build", { binding, head, tree, issues });
  }
  const build = log.read("build");
  requireProof(
    build.binding === binding && sha.test(build.head) && sha.test(build.tree),
    "Update inputs changed",
  );
  const { head, tree, issues } = build;
  const confirm = () => {
    provider.confirm();
    requireProof(same(provider.issues(), issues), "Managed issue evidence changed");
  };
  if (mode === "prepare" && !log.has("candidate")) {
    confirm();
    if (!log.has("push")) {
      requireProof(!provider.pulls().length && !provider.branchHead(), "Maintenance work appeared");
      log.write("push", { head });
      provider.push(head);
    }
    requireProof(provider.branchHead() === head, reconcile);
    if (!log.has("open")) {
      confirm();
      requireProof(!provider.pulls().length, "Existing maintenance pull request");
      log.write("open", { head });
      provider.open(issues);
    }
    const pulls = provider.pulls();
    requireProof(
      pulls.length === 1 &&
        pulls[0].head === head &&
        pulls[0].tree === tree &&
        pulls[0].baseSha === baseSha &&
        pulls[0].branch === branch &&
        pulls[0].repository === policy.repository &&
        pulls[0].author &&
        Number.isSafeInteger(pulls[0].number),
      reconcile,
    );
    log.write("candidate", pulls[0]);
  }
  requireProof(log.has("candidate"), reconcile);
  const candidate: Candidate = log.read("candidate");
  const { number } = candidate;
  requireProof(
    candidate.head === head &&
      candidate.tree === tree &&
      candidate.baseSha === baseSha &&
      candidate.repository === policy.repository &&
      candidate.branch === branch &&
      Number.isSafeInteger(number) &&
      number > 0,
    reconcile,
  );
  const current = () => {
    confirm();
    requireProof(
      same(provider.pull(number), candidate) && provider.branchHead() === head,
      "Pull request changed",
    );
  };
  if (mode === "prepare") {
    current();
    return { status: "prepared", head, number, held };
  }
  if (mode === "verify") {
    const reviewers = policy.reviewers.filter(
      (login) => login.toLowerCase() !== candidate.author.toLowerCase(),
    );
    requireProof(reviewers.length, "No independent reviewer configured");
    for (const step of ["review", "verification"]) {
      current();
      const done = step + "-requested";
      if (!log.has(step)) {
        log.write(step, candidate);
        if (step === "review") provider.requestReview(candidate, reviewers);
        else provider.requestVerification(candidate);
        log.write(done, candidate);
      }
      requireProof(log.has(done) && same(log.read(done), candidate), reconcile);
    }
    return { status: "requested", head, number, held };
  }

  if (mode === "review") {
    const app = reviewer(plan, candidate, auth);
    const inspect = () => {
      requireProof(!log.has("merge"), reconcile);
      for (const name of ["review", "review-requested", "verification", "verification-requested"]) {
        requireProof(log.has(name) && same(log.read(name), candidate), reconcile);
      }
      current();
      requireProof(same(provider.pulls(), [candidate]), "Ambiguous maintenance work");
      const live = provider.live(candidate);
      const attempt = admit(policy, candidate, live, false);
      const reviews = live.reviews.filter(
        (r) => r.user.login.toLowerCase() === app.login && r.commit_id === head,
      );
      return { attempt, reviews };
    };
    const before = inspect();
    requireProof(provider.reproduce() === tree, "Reproduced lock tree differs from the prepared commit");
    const after = inspect();
    requireProof(same(before.attempt, after.attempt), "Verification attempt changed during review");
    const intent = { candidate, binding, reviewer: app.login, attempt: after.attempt };
    const receipt = (review: Live["reviews"][number]) => ({
      ...intent,
      id: approvedReviewId(policy, candidate, review),
    });
    const finish = (data: typeof after, posted?: Live["reviews"][number]) => {
      requireProof(same(data.attempt, intent.attempt) && data.reviews.length === 1, reconcile);
      const approved = receipt(data.reviews[0]);
      if (posted !== undefined) requireProof(same(receipt(posted), approved), reconcile);
      if (!log.has("approved")) log.write("approved", approved);
      else requireProof(same(log.read("approved"), approved), reconcile);
      return { status: "reviewed", head, number, reviewId: approved.id, held };
    };
    if (log.has("approval")) {
      requireProof(same(log.read("approval"), intent), reconcile);
      return finish(after);
    }
    requireProof(!log.has("approved") && !before.reviews.length && !after.reviews.length, reconcile);
    log.write("approval", intent);
    return app.submit().then((posted) => {
      requireProof(posted, "Missing approval receipt");
      return finish(inspect(), posted);
    });
  }

  if (!log.has("merge")) {
    const mergeProof = () => {
      current();
      const live = provider.live(candidate);
      const attempt = admit(policy, candidate, live);
      // A separately operated reviewer may have no local intent. Once this
      // installation has attempted approval, only its reconciled review counts.
      if (!log.has("approval") && !log.has("approved")) return { attempt };
      requireProof(log.has("approval") && log.has("approved"), reconcile);
      const reviewer = policy.reviewers[0];
      const intent = { candidate, binding, reviewer, attempt };
      const reviews = live.reviews.filter(
        (review) => review.user.login.toLowerCase() === reviewer && review.commit_id === head,
      );
      requireProof(same(log.read("approval"), intent) && reviews.length === 1, reconcile);
      const id = approvedReviewId(policy, candidate, reviews[0]);
      requireProof(same(log.read("approved"), { ...intent, id }), reconcile);
      return { attempt, id };
    };
    const attempt = mergeProof();
    log.write("merge", candidate);
    const confirmed = mergeProof();
    requireProof(same(attempt, confirmed), "Verification attempt changed before merge");
    provider.merge(candidate);
  }
  requireProof(same(log.read("merge"), candidate), reconcile);
  const landed = provider.landed(candidate);
  requireProof(
    landed &&
      landed.head === head &&
      landed.baseSha === baseSha &&
      landed.tree === tree &&
      sha.test(landed.sha) &&
      ![head, baseSha].includes(landed.sha),
    reconcile,
  );
  if (!log.has("landed")) log.write("landed", landed);
  else requireProof(same(log.read("landed"), landed), reconcile);
  return { status: "merged", number, sha: landed.sha, deployed: false, held };
}
