import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { validateReleaseCoverage } from "./release-coverage";
import { validateUpdateHandoff } from "./update-handoff";
import { discoverInventory } from "./update-inventory";
import { allowHeldNeighbour, uncoveredLock, verifyScopedBase } from "./update-base-proof";
import { majorReviews, qualifyGroups, protectedGaps } from "./update-qualification";
import { command, generateTree, git } from "./update-lifecycle-edits";
import { githubProvider } from "./update-lifecycle-github";
import { hash, planUpdates, requireProof, sha, type Policy } from "./update-lifecycle-plan";
import { takeReviewCredentials } from "./update-review";
import { executeLifecycle } from "./update-lifecycle-run";
import { matchesBatch } from "./update-security";

function externalState(cwd: string, root: string, repository: string) {
  const outside = (dir: string) => {
    const path = relative(cwd, dir);
    return path === ".." || path.startsWith(".." + sep);
  };
  const path = resolve(cwd, root);
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  requireProof(
    outside(resolve(realpathSync(parent), relative(parent, path))),
    "Keep private update state outside the checkout",
  );
  let current = path;
  for (const piece of ["", ...repository.split("/")]) {
    current = join(current, piece);
    if (!existsSync(current)) mkdirSync(current, { recursive: true, mode: 0o700 });
    const stat = lstatSync(current);
    requireProof(
      stat.isDirectory() &&
        !(stat.mode & 0o077) &&
        outside(realpathSync(current)) &&
        (process.getuid === undefined || stat.uid === process.getuid()),
      "Private update state must be an owned mode-0700 directory",
    );
  }
  return current;
}

export function runUpdateLifecycle(args: string[], cwd: string, credentials = takeReviewCredentials()) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      file: { type: "string" },
      coverage: { type: "string" },
      "state-dir": { type: "string" },
      json: { type: "boolean" },
      qualify: { type: "boolean" },
      prepare: { type: "boolean" },
      verify: { type: "boolean" },
      review: { type: "boolean" },
      merge: { type: "boolean" },
    },
  });
  const modes = (["prepare", "verify", "review", "merge"] as const).filter((mode) => values[mode]);
  requireProof(
    values.file &&
      values.coverage &&
      modes.length <= 1 &&
      (!values.qualify || (!modes.length && !values["state-dir"])) &&
      (!modes.length || values["state-dir"]) &&
      tokens.length === Object.keys(values).length,
    "Expected --file HANDOFF --coverage COVERAGE [--qualify | --state-dir PRIVATE_DIR --prepare|--verify|--review|--merge] [--json]",
  );
  cwd = realpathSync(cwd);
  const handoffPath = resolve(cwd, values.file),
    coveragePath = resolve(cwd, values.coverage);
  const handoff = readFileSync(handoffPath),
    coverage = readFileSync(coveragePath);
  const input = JSON.parse(handoff.toString());
  const { baseSha } = input;
  requireProof(typeof baseSha === "string" && sha.test(baseSha), "Expected a full audited commit SHA");
  const readAtBase = (file: string) => {
    requireProof(
      /^100(644|755) blob /.test(git(cwd, "ls-tree", baseSha, "--", file)),
      "Missing tracked update configuration",
    );
    return JSON.parse(git(cwd, "show", baseSha + ":" + file));
  };
  const policy: Policy = readAtBase(".prs/update-policy.json");
  const { repository } = policy;
  const validated = validateUpdateHandoff(input, coverage, { repository, baseSha });
  const approved = readAtBase(".prs/inventory.lock.json");
  const discovered = discoverInventory(cwd, baseSha);
  const report = validateReleaseCoverage(JSON.parse(coverage.toString()));
  const plan = planUpdates(policy, approved, discovered, validated, hash(handoff));
  plan.protectedPackages.push(...protectedGaps(report));
  // A solver in another lock must not introduce an affected dependency
  // incidentally, including findings without a proposed update.
  for (const { ecosystem, security } of report.advisories) {
    for (const finding of security ?? []) {
      for (const lock of report.lockfiles) if (lock.ecosystem === ecosystem)
        plan.protectedPackages.push({ path: lock.path, name: finding.package });
    }
  }
  const missing = discovered.components.filter(
    (row) =>
      ["composer", "npm"].includes(row.type) &&
      !report.lockfiles.some((lock) => lock.path === row.path && lock.ecosystem === row.type),
  );
  if (missing.length) {
    plan.held.push(
      ...plan.updates.splice(0).map((u) => ({ issueKey: u.issueKey, reasons: ["incomplete-inventory"] })),
    );
    validated.gaps.push(
      ...missing.map((row) => ({
        scope: row.path,
        reason: "missing-lock",
        detail: "Reviewed lock absent from coverage",
      })),
    );
  }
  const proposals = [...validated.held, ...validated.groups.flatMap((group) => group.updates)];
  const tracked = (file: string) => {
    requireProof(discovered.components.some((row) =>
      (["npm", "composer"].includes(row.type) && (row.path === file || row.manifest === file)) ||
      (["composer-patch", "patch-lock"].includes(row.type) && row.path === file)),
    "Unknown tracked dependency file");
    return command(cwd, "git", ["--no-replace-objects", "cat-file", "blob", baseSha + ":" + file]);
  };
  for (const path of new Set(plan.updates.filter((u) => u.proof).map((u) => u.path))) {
    const edits = plan.updates.filter((u) => u.path === path);
    const valid = verifyScopedBase(report, edits, tracked(path), discovered.components, tracked);
    const disjoint = plan.held.every((item) => {
      const held = proposals.find((edit) => edit.issueKey === item.issueKey);
      return held && allowHeldNeighbour(edits, held, item.reasons);
    });
    if (!valid || !disjoint) {
      plan.protectedPackages.push(...edits.map(edit => ({path, name: edit.package})));
      plan.updates = plan.updates.filter((u) => u.path !== path);
      plan.held.push(...edits.map(({ issueKey }) => ({
        issueKey, reasons: [valid ? "conflicting-held-update" : "invalid-lock-proof"],
      })));
    }
  }
  for (const edit of plan.updates.filter(u => u.security)) {
    const path = uncoveredLock(edit, plan.updates, discovered.components, tracked, report);
    if (!path) continue;
    plan.held.push({ issueKey: edit.issueKey, reasons: ["uncovered-security-lock", path] });
    plan.protectedPackages.push({ path: edit.path, name: edit.package });
    plan.updates = plan.updates.filter(u => u !== edit);
  }
  const started = Date.parse(JSON.parse(coverage.toString()).startedAt);
  function fresh() {
    requireProof(
      Date.now() - started <= policy.maxAgeSeconds * 1000 && Date.now() >= started,
      "Stale update coverage",
    );
  }
  fresh();
  const { updates, held } = plan;
  const batch = plan.securityBatch;
  const needsReceipt = !!validated.securityBatch && (
    !batch || !matchesBatch(updates, batch.issueKeys) || !updates.some(edit => edit.security) ||
    updates.some(edit => !edit.proof || Object.hasOwn(policy.exceptions, edit.package))
  );
  function describeHold(item: typeof held[number]) {
    const proposal = proposals.find(edit => edit.issueKey === item.issueKey);
    if (proposal?.risk !== "security" && !validated.security?.[item.issueKey]) return item;
    return { ...item, path: proposal?.path, owner: proposal?.owner, risk: "security",
      advisories: validated.security?.[item.issueKey]?.findings,
      nextAction: "Resolve the affected paths and requalify with fresh signed evidence." };
  }
  const holds = held.map(describeHold);
  plan.held = holds;
  if (values.qualify) {
    const result = qualifyGroups(updates, report.workspaces ?? [], (group) => {
      const temp = mkdtempSync(join(realpathSync(tmpdir()), "prs-qualify-"));
      try {
        return generateTree(cwd, temp, { ...plan, updates: group }).tree;
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
    fresh();
    requireProof(readFileSync(handoffPath).equals(handoff) && readFileSync(coveragePath).equals(coverage),
      "Update evidence changed during qualification");
    if (needsReceipt || (batch && batch.tree !== result.tree)) result.requiresFreshEvidence = true;
    return { status: "qualification", majorReviews: majorReviews(report.lockfiles), repository, baseSha, ...result, held: [...holds, ...result.held.map(describeHold)], gaps: validated.gaps };
  }
  if (!modes.length) return { status: "preview", repository, baseSha, updates, held: holds, gaps: validated.gaps,
    ...(needsReceipt && { requiresFreshEvidence: true }) };
  requireProof(!needsReceipt, "Security batch changed. Requalify and supply fresh signed evidence.");
  requireProof(policy.enabled && (modes[0] !== "merge" || policy.autoMerge), "Update operation disabled");
  if (modes[0] === "review") {
    requireProof(
      credentials.repository === repository &&
        held.every((item) => {
          const proposal = proposals.find((edit) => edit.issueKey === item.issueKey);
          return proposal && allowHeldNeighbour(updates, proposal, item.reasons);
        }),
      "Untrusted review repository or held update in a proposed lockfile",
    );
  }
  const origin = git(cwd, "remote", "get-url", "origin");
  requireProof(
    ["https://github.com/" + repository, "git@github.com:" + repository].includes(
      origin.replace(/\.git$/, ""),
    ) && git(cwd, "remote", "get-url", "--push", "origin") === origin,
    "Unexpected repository or write remote",
  );
  const state = externalState(cwd, values["state-dir"]!, repository);
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "prs-updates-"));
  try {
    const provider = githubProvider(cwd, temp, plan, handoff, coverage, () => {
      fresh();
      requireProof(
        readFileSync(handoffPath).equals(handoff) && readFileSync(coveragePath).equals(coverage),
        "Update evidence changed during preparation",
      );
    });
    return executeLifecycle(modes[0], plan, state, provider, credentials);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
