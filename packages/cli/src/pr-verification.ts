import { hash, requireProof, sha, verificationPins, type Policy } from "./update-lifecycle-plan";

export type VerificationPolicy = Pick<Policy,
  "repository" | "checkApp" | "requiredChecks" | "maxAgeSeconds" | "verificationWorker" | "verificationPolicy"
>;

export type VerificationCandidate = {
  repository: string;
  number: number;
  author: string;
  branch: string;
  baseSha: string;
  head: string;
  tree: string;
};

export type VerificationLive = VerificationCandidate & {
  tip: string;
  closed: boolean;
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
};

export function verificationRequest(candidate: VerificationCandidate, policy: VerificationPolicy) {
  const { repository, number, baseSha, head, tree } = candidate;
  const { requiredChecks } = policy;
  requireProof(
    repository === policy.repository && /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repository) &&
      Number.isSafeInteger(number) && number > 0 &&
      [baseSha, head, tree].every(value => typeof value === "string" && sha.test(value)) &&
      baseSha !== head && Array.isArray(requiredChecks) && requiredChecks.length &&
      requiredChecks.every(name => typeof name === "string" && name && name.trim() === name) &&
      new Set(requiredChecks).size === requiredChecks.length,
    "Invalid verification request",
  );
  return {
    event_type: "prs-update-verification",
    client_payload: { version: 1, repository, number, baseSha, head, tree, checks: [...requiredChecks] },
  };
}

// The publisher hashes compact JSON in this exact order and adds a fresh UUID per attempt.
export function verificationDigest(policy: VerificationPolicy, { baseSha, head, tree }: VerificationCandidate) {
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

export function verifyCandidateChecks(
  candidate: VerificationCandidate,
  policy: VerificationPolicy,
  live: VerificationLive,
) {
  verificationRequest(candidate, policy);
  const now = Date.now();
  const fresh = (time: string) =>
    Date.parse(time) <= now && now - Date.parse(time) <= policy.maxAgeSeconds * 1000;
  requireProof(
    candidate.repository === live.repository && candidate.number === live.number &&
      candidate.baseSha === live.baseSha && candidate.head === live.head && candidate.tree === live.tree &&
      candidate.author === live.author && candidate.branch === live.branch &&
      live.tip === candidate.baseSha && live.closed === false &&
      Number.isSafeInteger(policy.maxAgeSeconds) && policy.maxAgeSeconds > 0 && policy.maxAgeSeconds <= 86400 &&
      typeof policy.checkApp === "string" && /^[a-z0-9][a-z0-9-]*$/i.test(policy.checkApp),
    "Verification target or policy changed",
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
  requireProof(attempt, "Missing verification attempt");
  return attempt;
}
