import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validateSecurityPin, validateTransitiveDelta } from "./update-lock-delta";
import type { LockProof, UpdateProposal } from "@prs/contracts";
import type { validateUpdateHandoff } from "./update-handoff";
import { riskHold, securityFirst, supportedUpgrade, trustedBatch, type SecurityEvidence } from "./update-security";

export function requireProof(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}
export const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const sha = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const account = /^[a-z0-9][a-z0-9-]{0,38}(?:\[bot\])?$/i;
const packageName = /^(?:@?[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const imageName = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/;
type Image = { package: string; version: string; digest: string };
export type Policy = {
  version: number;
  repository: string;
  enabled: boolean;
  autoMerge: boolean;
  branch: string;
  owner: string;
  releasePath: string;
  requiredChecks: string[];
  reviewers: string[];
  maxAgeSeconds: number;
  checkApp: string;
  securityPublicKey?: string;
  verificationWorker?: string;
  verificationPolicy?: string;
  allowTransitiveLockChanges?: boolean;
  automaticUpdates: { patch: boolean; minor: boolean; major: boolean };
  exceptions: Record<string, string>;
  images?: Image[];
};
type Inventory = {
  version: number;
  components: { type: string; path: string; owner: string; manifest?: string; source?: string }[];
};
type Validated = ReturnType<typeof validateUpdateHandoff>;
export type Edit = UpdateProposal & { digest?: string; proof?: LockProof; security?: SecurityEvidence };
export type Plan = ReturnType<typeof planUpdates>;

export function verificationPins(policy: Pick<Policy, "verificationWorker" | "verificationPolicy">) {
  const { verificationWorker: worker, verificationPolicy: profile } = policy;
  requireProof(
    typeof worker === "string" &&
      /^[a-z0-9][a-z0-9./_:-]*@sha256:[a-f0-9]{64}$/.test(worker) &&
      typeof profile === "string" &&
      /^[a-f0-9]{64}$/.test(profile),
    "Automatic merging requires trusted verification pins in the base policy",
  );
  return { worker, policy: profile };
}

export function validatePolicy(policy: Policy) {
  const p = policy;
  requireProof(
    p.version === 1 &&
      /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(p.repository) &&
      /^maintenance\/[a-z0-9-]+$/.test(p.branch) &&
      typeof p.enabled === "boolean" &&
      typeof p.autoMerge === "boolean" &&
      p.owner &&
      p.releasePath &&
      Number.isSafeInteger(p.maxAgeSeconds) &&
      p.maxAgeSeconds > 0 &&
      p.maxAgeSeconds <= 86400 &&
      Array.isArray(p.requiredChecks) &&
      p.requiredChecks.length >= 1 &&
      p.requiredChecks.every((name) => typeof name === "string" && name.trim() === name && name.length > 0) &&
      new Set(p.requiredChecks).size === p.requiredChecks.length &&
      Array.isArray(p.reviewers) &&
      p.reviewers.every((login) => account.test(login)) &&
      typeof p.checkApp === "string" &&
      (!p.enabled || (p.reviewers.length > 0 && account.test(p.checkApp))) &&
      typeof p.automaticUpdates?.patch === "boolean" &&
      typeof p.automaticUpdates.minor === "boolean" &&
      p.automaticUpdates.major === false &&
      (p.allowTransitiveLockChanges === undefined || typeof p.allowTransitiveLockChanges === "boolean") &&
      p.exceptions &&
      typeof p.exceptions === "object" &&
      !Array.isArray(p.exceptions) &&
      Object.values(p.exceptions).every((v) => ["manual", "patch-only"].includes(v)) &&
      (p.images === undefined || Array.isArray(p.images)),
    "Unsupported or incomplete update policy",
  );
  if (p.enabled && p.autoMerge) verificationPins(p);
}

// Inventory records structural ownership, not authority to edit newly discovered files.
// Compare both directions so removals, moves and changed owners fence their old scope too.
function changedScopes(approved: Inventory, discovered: Inventory) {
  function index(snapshot: Inventory) {
    requireProof(snapshot?.version === 1 && Array.isArray(snapshot.components) &&
      Object.keys(snapshot).length === 2, "Invalid inventory");
    const rows = new Map<string, Inventory["components"][number]>();
    for (const row of snapshot.components) {
      requireProof(row && [row.type, row.owner, row.path].every(v => typeof v === "string" && v.trim()) &&
        Object.entries(row).every(([key, value]) =>
          ["type", "owner", "path", "manifest", "source"].includes(key) &&
          typeof value === "string" && value.trim()) &&
        (row.type !== "workspace" || row.source), "Invalid inventory component");
      const key = JSON.stringify([row.type, row.owner, row.path, row.manifest, row.source]);
      requireProof(!rows.has(key), "Duplicate inventory component");
      rows.set(key, row);
    }
    return rows;
  }
  const before = index(approved), after = index(discovered);
  const changed = new Set<string>();
  for (const [from, to] of [[before, after], [after, before]]) {
    for (const [key, row] of from) {
      if (to.has(key)) continue;
      changed.add(row.path);
      if (row.manifest) changed.add(row.manifest);
      if (row.type === "workspace" && row.source) changed.add(row.source);
    }
  }
  return changed;
}

export function planUpdates(
  policy: Policy,
  approved: Inventory,
  discovered: Inventory,
  validated: Validated,
  handoffSha256: string,
) {
  validatePolicy(policy);
  const changed = changedScopes(approved, discovered);
  requireProof(
    validated.version === 1 &&
      validated.status === "validated" &&
      sha.test(validated.baseSha) &&
      validated.repository === policy.repository,
    "Wrong update handoff",
  );
  const held = validated.held.map(({ issueKey, reasons }) => ({ issueKey, reasons }));
  const updates: Edit[] = [];
  const trusted = trustedBatch(policy, validated);
  for (const group of validated.groups)
    for (const edit of group.updates) {
      const { ecosystem, path, owner, releasePath, issueKey, lockedVersion, targetVersion } = edit;
      const matches = approved.components.filter(
        (row) =>
          row.path === path && row.type === ecosystem && (ecosystem !== "docker" || row.source === edit.package),
      );
      const manifest = matches[0]?.manifest;
      if (changed.has(path) || (manifest && changed.has(manifest))) {
        held.push({ issueKey, reasons: ["inventory-drift"] });
        continue;
      }
      const requiresReview =
        manifest &&
        approved.components.some(
          (row) =>
            (row.type === "unresolved" && (row.path === manifest || row.manifest === manifest)) ||
            (row.type === "composer-patch" && row.manifest === manifest && row.source === edit.package),
        );
      const minor = lockedVersion.split(".")[1] !== targetVersion.split(".")[1];
      const exception = Object.hasOwn(policy.exceptions, edit.package)
        ? policy.exceptions[edit.package]
        : undefined;
      const security = validated.security?.[issueKey];
      const proof = validated.proofs?.find(row => row.path === path && row.ecosystem === ecosystem)?.proof;
      if (edit.risk === "security" && (!trusted || !proof || !validated.securityBatch?.issueKeys.includes(issueKey))) {
        held.push({ issueKey, reasons: ["untrusted-security-batch"] });
        continue;
      }
      let allowed =
        !requiresReview &&
        matches.length === 1 &&
        matches[0].owner === owner &&
        owner === policy.owner &&
        group.owner === owner &&
        releasePath === policy.releasePath &&
        group.releasePath === releasePath &&
        edit.state === "pending" &&
        !riskHold(edit, security) && supportedUpgrade(lockedVersion, targetVersion) &&
        (!security || manifest === security.findings[0].manifest) &&
        (!trusted || !exception) &&
        !edit.exclusions.length &&
        exception !== "manual" &&
        (minor ? policy.automaticUpdates.minor && exception !== "patch-only" : policy.automaticUpdates.patch) &&
        path.split("/").every((p) => /^[a-zA-Z0-9_.@-]+$/.test(p) && p !== ".." && p !== "." && p !== ".git");
      if (ecosystem === "docker") {
        const pins = (policy.images ?? []).filter(
          (pin) => pin.package === edit.package && pin.version === targetVersion,
        );
        allowed &&=
          imageName.test(edit.package) &&
          /(^|\/)(docker-)?compose\.ya?ml$/.test(path) &&
          pins.length === 1 &&
          digest.test(pins[0].digest) &&
          approved.components.filter((row) => row.type === "docker" && row.source === edit.package).length === 1 &&
          ["image-pins", "maintenance-contracts"].every((check) => policy.requiredChecks.includes(check));
        if (allowed) updates.push({ ...edit, digest: pins[0].digest });
      } else {
        allowed &&=
          packageName.test(edit.package) &&
          ((ecosystem === "npm" && /(^|\/)package-lock\.json$/.test(path)) ||
            (ecosystem === "composer" && /(^|\/)composer\.lock$/.test(path)));
        if (allowed) {
          updates.push(proof ? { ...edit, proof, ...(security && { security }) } : edit);
        }
      }
      if (!allowed) held.push({ issueKey, reasons: ["manual-policy-or-unknown-scope"] });
    }
  const blocked = new Set(held.map(item => item.issueKey));
  const protectedPackages = [
    ...validated.held,
    ...validated.groups.flatMap(group => group.updates.filter(row => blocked.has(row.issueKey))),
  ].map(row => ({path: row.path, name: row.package}));
  for (const patch of approved.components) {
    if (patch.type !== "composer-patch" || !patch.source) continue;
    for (const lock of approved.components) {
      if (lock.type === "composer" && lock.manifest === patch.manifest)
        protectedPackages.push({path: lock.path, name: patch.source});
    }
  }
  return {
    protectedPackages,
    policy,
    baseSha: validated.baseSha,
    coverageSha256: validated.coverageSha256,
    handoffSha256,
    updates: updates.sort(securityFirst),
    ...(trusted && validated.securityBatch && { securityBatch: validated.securityBatch }),
    held,
  };
}

const npmInstallFlags = [
  "dev", "devOptional", "optional", "peer", "inBundle", "extraneous", "hasShrinkwrap", "link", "hasInstallScript",
];

// Resolve once against the original lock. Another copy can already have the
// target version, so looking up the new version could select a different path.
export function npmPinPath(lock: any, edit: Edit) {
  const suffix = "node_modules/" + edit.package;
  const matches = Object.keys(lock.packages).filter((path) =>
    (path === suffix || path.endsWith("/" + suffix)) && lock.packages[path]?.version === edit.lockedVersion,
  );
  requireProof(matches.length === 1, "Missing or ambiguous npm pin");
  const path = matches[0];
  requireProof(path === suffix || edit.proof, "Nested npm updates require lock proof");
  const entry = lock.packages[path];
  requireProof(
    /^(?:node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*\/)*$/i.test(path.slice(0, -suffix.length)) &&
      (entry.name === undefined || entry.name === edit.package) && !entry.link,
    "Unsupported npm installation path or alias",
  );
  return path;
}

// Preserve exact-entry validation unless the policy and solver proof permit a graph delta.
export function validateLock(
  ecosystem: string, before: any, after: any, updates: Edit[],
  allowTransitiveChanges = false, exceptions: Record<string, string> = {},
) {
  const roots = new Set<string>();
  const expected = structuredClone(before);
  for (const edit of updates) {
    const path = ecosystem === "npm" ? npmPinPath(before, edit) : undefined;
    roots.add(path ?? edit.package);
    const lookup = (lock: any) => {
      if (path) return lock.packages[path];
      const matches = [...lock.packages, ...(lock["packages-dev"] ?? [])].filter(
        (row) => row.name === edit.package,
      );
      requireProof(matches.length === 1, "Missing or ambiguous Composer pin");
      return matches[0];
    };
    const old = lookup(expected),
      next = lookup(after);
    requireProof(
      old?.version === edit.lockedVersion &&
        next?.version === edit.targetVersion &&
        !next.link &&
        !next.hasInstallScript &&
        old.name === next.name,
      "Unexpected lock entry or install script",
    );
    if (edit.risk === "security") validateSecurityPin(ecosystem === "npm", edit.package, old, next);
    if (ecosystem === "npm") {
      requireProof(
        npmInstallFlags.every((key) => Object.hasOwn(old, key) === Object.hasOwn(next, key) && old[key] === next[key]),
        "Unexpected npm install classification change",
      );
    }
    for (const [from, to] of [
      [old.resolved, next.resolved],
      [old.dist?.url, next.dist?.url],
      [old.source?.url, next.source?.url],
    ]) {
      if (from === to) continue;
      requireProof(
        from &&
          to &&
          new URL(to).protocol === "https:" &&
          new URL(from).origin === new URL(to).origin &&
          !new URL(to).username &&
          !new URL(to).password,
        "Unreviewed package source change",
      );
    }
    for (const key of Object.keys(old)) delete old[key];
    Object.assign(old, next);
  }
  if (isDeepStrictEqual(expected, after)) return;
  requireProof(allowTransitiveChanges && updates.length && updates.every((edit) => edit.proof), "Unexpected lock changes");
  validateTransitiveDelta(ecosystem, before, after, expected, roots, exceptions);
}

export function inspectIndex(raw: Buffer, expected: string) {
  requireProof("sha256:" + hash(raw) === expected, "Registry digest changed");
  const { manifests } = JSON.parse(raw.toString());
  for (const architecture of ["amd64", "arm64"]) {
    requireProof(
      manifests?.some(
        (m: any) =>
          m.platform?.os === "linux" && m.platform.architecture === architecture && digest.test(m.digest),
      ),
      "Missing Linux image for " + architecture,
    );
  }
}
export function replacePin(
  text: string,
  edit: Pick<Edit, "package" | "lockedVersion" | "targetVersion" | "digest">,
) {
  const lines = text.split("\n");
  const prefix = "image: " + edit.package + ":" + edit.lockedVersion + "@";
  const matches = lines.flatMap((line, i) =>
    line.trim().startsWith(prefix) && digest.test(line.trim().slice(prefix.length)) ? [i] : [],
  );
  requireProof(matches.length === 1 && digest.test(edit.digest ?? ""), "Ambiguous or stale image declaration");
  const i = matches[0];
  lines[i] = lines[i].replace(
    lines[i].trim(),
    "image: " + edit.package + ":" + edit.targetVersion + "@" + edit.digest,
  );
  return lines.join("\n");
}
