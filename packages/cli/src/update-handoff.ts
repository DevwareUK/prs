import { createHash } from "node:crypto";
import { UpdateHandoff, securitySigningPayload, type UpdateProposal } from "@prs/contracts";
import { validateReleaseCoverage } from "./release-coverage";
import { scopedInventory, scopedObservation, workspaceCoverage } from "./update-scope";
import { riskHold, securityEvidence, securityFirst, supportedUpgrade, within, type SecurityEvidence } from "./update-security";

type Coverage = ReturnType<typeof validateReleaseCoverage>;

function holdReasons(item: UpdateProposal, coverage: Coverage, now: number, evidence?: SecurityEvidence) {
  const reasons: string[] = [];
  if (item.state !== "pending") reasons.push(item.state);
  const risk = riskHold(item, evidence);
  if (risk) reasons.push(risk);
  if (!evidence && item.risk === "compatible" && coverage.advisories.some(row =>
    row.ecosystem === item.ecosystem && row.security?.some(f => f.package === item.package &&
      (within(item.lockedVersion, f.affectedFrom, f.fixedFrom) || within(item.targetVersion, f.affectedFrom, f.fixedFrom)))))
    reasons.push("security-classification-required");
  if (item.exclusions.length) reasons.push("excluded");
  if (!supportedUpgrade(item.lockedVersion, item.targetVersion)) reasons.push("unsupported-version");
  const matches = (scope: { path: string; ecosystem: string }) =>
    scope.path === item.path && scope.ecosystem === item.ecosystem;
  const lock = coverage.lockfiles.find(matches);
  const scoped = !!lock?.proof && (item.ecosystem === "npm" ||
    (item.ecosystem === "composer" && !!lock.proof.solverSha256));
  if (item.risk === "security" && !scoped) reasons.push("missing-lock-proof");
  if (lock?.proof && !scoped) reasons.push("invalid-solver-proof");
  if (scoped && item.ecosystem === "npm" && !workspaceCoverage(coverage, item.path, now)) reasons.push("incomplete-workspace");
  if (coverage.inventoryGaps.length && !(scoped && scopedInventory(coverage, item))) reasons.push("inventory-gaps");
  if (!lock || !lock.checkedCount || (lock.status !== "complete" &&
      !(scoped && scopedObservation(lock, lock, item)))) reasons.push("incomplete-release");
  const advisories = coverage.advisories.filter(matches);
  if (evidence && evidence.findings.some(f => !advisories[0].sources.includes(f.source) ||
      new URL(f.source).username || new URL(f.source).password)) reasons.push("unverified-advisory-source");
  if (!advisories.length || (scoped && (advisories.length !== 1 || advisories[0].resultRef === lock?.comparison?.resultRef)) || advisories.some(row =>
    row.repository !== coverage.baseline.repository || row.revision !== coverage.baseline.revision ||
    !row.sources.length || ((row.gaps.length || row.checkedCount !== lock?.packageCount) &&
      !(scoped && lock && scopedObservation(lock, row, item))) ||
    Date.parse(row.observedAt) < Date.parse(coverage.startedAt) || Date.parse(row.observedAt) > now
  )) reasons.push("incomplete-advisory");
  const findings = lock?.findings.filter(row => row.package === item.package &&
    row.lockedVersion === item.lockedVersion &&
    !(scoped && row.status === "held" && row.targetVersion !== item.targetVersion &&
      /^v?\d+\.\d+\.\d+$/.test(row.targetVersion) &&
      Number(row.targetVersion.replace(/^v/, "").split(".")[0]) > Number(item.lockedVersion.replace(/^v/, "").split(".")[0]) &&
      (!row.schedule?.preparation || row.schedule.preparation.status === "paused")));
  const finding = findings?.[0];
  if (findings?.length !== 1 || !finding || finding.status !== "compatible" ||
      finding.targetVersion !== item.targetVersion || finding.evidence !== item.compatibilityEvidence) {
    reasons.push("unverified-finding");
  }
  if (lock?.findings.some((row) =>
    (scoped || (row.package === item.package && row.lockedVersion === item.lockedVersion)) &&
    (row.status === "scheduled" || (row.schedule?.preparation && row.schedule.preparation.status !== "paused")))) {
    reasons.push("existing-preparation");
  }
  return reasons;
}

export function validateUpdateHandoff(input: unknown, receipt: Buffer, expected: {
  repository: string; baseSha: string;
}, now = Date.now()) {
  const coverage = validateReleaseCoverage(JSON.parse(receipt.toString("utf8")), now);
  const parsed = UpdateHandoff.safeParse(input);
  if (!parsed.success) {
    throw new Error(`Invalid update handoff: ${parsed.error.issues.map(i => i.path.join(".")).join(", ")}`);
  }
  const { updates, ...identity } = parsed.data;
  if (identity.repository !== expected.repository || identity.baseSha !== expected.baseSha ||
      coverage.baseline.repository !== expected.repository || coverage.baseline.revision !== expected.baseSha) {
    throw new Error("Update handoff baseline does not match the selected repository and revision.");
  }
  if (createHash("sha256").update(receipt).digest("hex") !== identity.coverageSha256) {
    throw new Error("Release coverage receipt digest mismatch.");
  }
  if (now - Date.parse(coverage.startedAt) > 24 * 60 * 60 * 1000) throw new Error("Stale audit run.");

  const security = new Map<string, SecurityEvidence>();
  const batch = identity.securityBatch;
  const signedPayload = batch && securitySigningPayload(parsed.data);
  const keys = new Map<string, UpdateProposal>();
  const pins = new Set<string>();
  const groups = new Map<string, { owner: string; releasePath: string; updates: UpdateProposal[] }>();
  const held: (UpdateProposal & { reasons: string[] })[] = [];
  const proposals = [...updates, ...(coverage.heldProposals ?? [])];
  for (const item of proposals.sort((a, b) => securityFirst(a, b) || (a.issueKey < b.issueKey ? -1 : a.issueKey > b.issueKey ? 1 : 0))) {
    const { issueKey, ecosystem, path, owner, releasePath } = item;
    const pin = JSON.stringify([ecosystem, path, item.package, item.lockedVersion]);
    const previous = keys.get(issueKey);
    if (previous && JSON.stringify(previous) === JSON.stringify(item)) continue;
    if (previous || pins.has(pin)) throw new Error("Conflicting update keys or pin proposals.");
    pins.add(pin);
    keys.set(issueKey, item);
    const evidence = securityEvidence(item, coverage);
    if (evidence) security.set(issueKey, evidence);
    const reasons = holdReasons(item, coverage, now, evidence);
    if (item.risk === "security" && !batch?.issueKeys.includes(issueKey)) reasons.push("missing-security-batch");
    if (reasons.length) {
      held.push({ ...item, reasons });
      continue;
    }
    const groupKey = JSON.stringify([owner, releasePath]);
    const group = groups.get(groupKey) ?? { owner, releasePath, updates: [] as UpdateProposal[] };
    group.updates.push(item);
    groups.set(groupKey, group);
  }
  const gaps = [...coverage.inventoryGaps, ...coverage.lockfiles.flatMap(lock => lock.gaps),
    ...coverage.advisories.flatMap(observation => observation.gaps)];
  const proofs = coverage.lockfiles.flatMap(({ ecosystem, path, proof }) => proof ? [{ ecosystem, path, proof }] : []);
  return {
    ...identity,
    ...(signedPayload && { signedPayload }),
    ...(security.size && { security: Object.fromEntries(security) }),
    ...(proofs.length && { proofs }),
    status: "validated", groups: [...groups.values()], held, gaps,
  };
}
