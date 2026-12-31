import { createHash, createPublicKey, verify } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SecurityFinding, UpdateProposal } from "@prs/contracts";
import type { validateReleaseCoverage } from "./release-coverage";
import type { validateUpdateHandoff } from "./update-handoff";
import type { Edit, Policy } from "./update-lifecycle-plan";

type Report = ReturnType<typeof validateReleaseCoverage>;
type Validated = ReturnType<typeof validateUpdateHandoff>;
export type SecurityEvidence = { detectedAt: string; findings: SecurityFinding[] };

export function version(value: string | null) {
  const parts = value && /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!parts) return;
  const numbers = parts.slice(1).map(Number);
  if (numbers.every(Number.isSafeInteger)) return numbers;
}

export function supportedUpgrade(from: string, to: string) {
  const previous = version(from), next = version(to);
  if (!previous || !next) return false;
  return previous[0] === next[0] && (previous[0] > 0 && previous[1] < next[1] ||
    previous[1] === next[1] && previous[2] < next[2]);
}

// Half-open intervals only. Never guess how an unsupported upstream range sorts.
export function within(value: string | null, lower: string | null, upper: string | null) {
  const v = version(value), lo = version(lower), hi = version(upper);
  const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  return !!(v && lo && hi && compare(lo, v) <= 0 && compare(v, hi) < 0);
}

export function securityEvidence(item: UpdateProposal, report: Report) {
  const rows = report.advisories.filter(row => row.path === item.path && row.ecosystem === item.ecosystem);
  const findings = rows.flatMap(row => (row.security ?? []).filter(f => f.package === item.package));
  if (!findings.length) return;
  return { detectedAt: rows[0].observedAt, findings };
}

export function riskHold(item: UpdateProposal, evidence?: SecurityEvidence) {
  if (item.risk !== "security") {
    if (evidence) return "security-classification-required";
    return item.risk === "compatible" ? undefined : item.risk;
  }
  if (!evidence?.findings.length) return "missing-security-evidence";
  if (!["npm", "composer"].includes(item.ecosystem)) return "unsupported-security-ecosystem";
  const ids = new Set<string>();
  const manifest = posix.join(posix.dirname(item.path), item.ecosystem === "npm" ? "package.json" : "composer.json");
  for (const f of evidence.findings) {
    if (ids.has(f.id) || f.manifest !== manifest ||
        !isDeepStrictEqual(f.occurrences, evidence.findings[0].occurrences)) return "conflicting-security-evidence";
    ids.add(f.id);
    if (!f.scanSha256) return "missing-candidate-scan";
    if (!within(item.lockedVersion, f.affectedFrom, f.fixedFrom) ||
        !within(item.targetVersion, f.fixedFrom, f.fixedUntil)) return "unverified-security-range";
    const pins = f.occurrences.filter(o => o.role !== "bundled");
    if (!pins.length || new Set(f.occurrences.map(o => o.path)).size !== f.occurrences.length ||
        pins.some(o => o.installed !== item.lockedVersion || o.candidate !== item.targetVersion))
      return "incomplete-security-paths";
    for (const o of f.occurrences) {
      if (!version(o.installed) || !within(o.candidate, f.fixedFrom, f.fixedUntil))
        return o.role === "bundled" ? "unfixed-bundled-copy" : "unfixed-installation";
    }
  }
}

// The site attests to the vendor and build scan with an existing signing key.
// Only its public key, from the audited commit, is accepted here.
export function trustedBatch(policy: Policy, validated: Validated) {
  const batch = validated.securityBatch;
  if (!batch || !validated.signedPayload || typeof policy.securityPublicKey !== "string" ||
      !policy.enabled || !policy.autoMerge || policy.reviewers.length !== 1 ||
      !policy.reviewers[0].endsWith("[bot]") || policy.reviewers[0] === policy.checkApp.toLowerCase() + "[bot]" ||
      policy.requiredChecks.length !== 2 || !policy.securityPublicKey.startsWith("-----BEGIN PUBLIC KEY-----") ||
      batch.policySha256 !== createHash("sha256").update(JSON.stringify(policy)).digest("hex")) return false;
  try {
    const key = createPublicKey(policy.securityPublicKey);
    return key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(validated.signedPayload), key, Buffer.from(batch.signature, "base64"));
  } catch {
    return false;
  }
}

export const securityFirst = (a: UpdateProposal, b: UpdateProposal) =>
  Number(b.risk === "security") - Number(a.risk === "security");

export function matchesBatch(updates: Edit[], keys: string[]) {
  return isDeepStrictEqual(updates.map(u => u.issueKey).sort(), keys);
}
