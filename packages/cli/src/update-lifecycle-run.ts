import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { hash, requireProof, sha, type Plan, type Policy } from "./update-lifecycle-plan";

export type Mode = "prepare" | "verify" | "merge";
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
    app?: { slug: string };
    status: string;
    conclusion: string;
    completed_at: string;
  }[];
  reviews: { user: { login: string }; state: string; commit_id: string; submitted_at: string }[];
};
export type Provider = {
  confirm(): void;
  issues(): number[];
  build(): Commit;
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

function admit(policy: Policy, candidate: Candidate, live: Live) {
  const now = Date.now();
  const fresh = (time: string) => Date.parse(time) <= now && now - Date.parse(time) <= policy.maxAgeSeconds * 1000;
  requireProof(
    Object.entries(candidate).every(([key, value]) => value === live[key as keyof Candidate]) &&
      live.tip === candidate.baseSha &&
      live.closed === false &&
      live.mergeable === true &&
      live.strict === true &&
      live.unresolved === false,
    "PR, main, protection or conflict drift",
  );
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
  }
  const latest = new Map<string, Live["reviews"][number]>();
  for (const review of live.reviews) {
    if (review.state !== "COMMENTED") latest.set(review.user.login.toLowerCase(), review);
  }
  requireProof(
    ![...latest.values()].some((review) => review.state === "CHANGES_REQUESTED") &&
      [...latest.entries()].some(
        ([login, review]) =>
          login !== live.author.toLowerCase() &&
          policy.reviewers.some((user) => user.toLowerCase() === login) &&
          review.state === "APPROVED" &&
          review.commit_id === live.head &&
          fresh(review.submitted_at),
      ),
    "Missing independent exact-head approval",
  );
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

export function executeLifecycle(mode: Mode, plan: Plan, state: string, provider: Provider) {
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
  requireProof(build.binding === binding && sha.test(build.head) && sha.test(build.tree), "Update inputs changed");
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
    requireProof(same(provider.pull(number), candidate) && provider.branchHead() === head, "Pull request changed");
  };
  if (mode === "prepare") {
    current();
    return { status: "prepared", head, number, held };
  }
  if (mode === "verify") {
    const reviewers = policy.reviewers.filter((login) => login.toLowerCase() !== candidate.author.toLowerCase());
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

  if (!log.has("merge")) {
    current();
    admit(policy, candidate, provider.live(candidate));
    log.write("merge", candidate);
    current();
    admit(policy, candidate, provider.live(candidate));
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
