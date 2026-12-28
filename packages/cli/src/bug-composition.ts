import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { auditLive } from "./bug-audit";
import { validateRepair, type CandidatePacket, type RepairGrant } from "./bug-candidate";
import { readPrivate } from "./bug-journal";
import { command, git } from "./update-lifecycle-edits";
import { hash, requireProof } from "./update-lifecycle-plan";

export type { CandidatePacket, RepairGrant };
type Repair = ReturnType<typeof validateRepair>;

function verifyEnvironment(cwd: string) {
  requireProof(
    !process.env.GIT_REPLACE_REF_BASE && !process.env.GIT_GRAFT_FILE &&
      !git(cwd, "for-each-ref", "--format=%(refname)", "refs/replace") &&
      !existsSync(resolve(cwd, git(cwd, "rev-parse", "--git-path", "info/grafts"))),
    "Repair composition requires unmodified Git ancestry",
  );
}

function verifyClaims(cwd: string, state: string, repairs: Repair[]) {
  const { grant, policy } = repairs[0];
  const prefix = "repair." + hash(grant.repository) + ".";
  const files = readdirSync(state);
  let spent = 0;
  for (const name of files.filter(n => n.startsWith(prefix) && n.endsWith(".claim"))) {
    const claim = readPrivate(cwd, join(state, name));
    requireProof(claim.repository === grant.repository && claim.day &&
      name === prefix + claim.attempt + ".claim", "Invalid claim journal");
    if (claim.day === grant.day) spent++;
    for (const repair of repairs) {
      if (claim.issue !== repair.grant.issue && claim.fingerprint !== repair.claim.fingerprint) continue;
      if (claim.attempt === repair.claim.attempt) {
        requireProof(!files.includes(name + ".resolved") && isDeepStrictEqual(claim, repair.claim),
          "Resolved or changed repair claim");
      } else {
        requireProof(files.includes(name + ".resolved") &&
          readPrivate(cwd, join(state, name + ".resolved")).attempt === claim.attempt,
          "Ambiguous repair claim");
      }
    }
  }
  requireProof(!files.includes(prefix + "lock") && spent >= repairs.length && spent <= policy.dailyLimit &&
    repairs.every(r => files.includes(prefix + r.claim.attempt + ".claim")), "Stale or excessive claims");
}

// A changed file must not replace a sibling's unchanged test, a directory,
// or an alternate spelling of an existing path on a case-insensitive filesystem.
function verifyPaths(cwd: string, repairs: Repair[], packets: CandidatePacket[]) {
  const base = repairs[0].grant.baseSha;
  const paths = new Map<string, string>();
  const key = (path: string) => path.toLowerCase().replace(/\.+(?=\/|$)/g, "");
  for (const path of command(cwd, "git", ["ls-tree", "-rz", "-t", "--name-only", base]).toString().split("\0")) {
    const id = key(path);
    paths.set(id, paths.has(id) ? "" : path);
  }
  const changed = new Map<string, number>();
  for (const [i, repair] of repairs.entries()) {
    for (const { path } of repair.diff) {
      const parts = path.split("/");
      for (let j = 1; j <= parts.length; j++) {
        const prefix = parts.slice(0, j).join("/");
        const id = key(prefix);
        requireProof(!prefix.endsWith(".") && (!paths.has(id) || paths.get(id) === prefix),
          "Ambiguous repair path");
        paths.set(id, prefix);
      }
      requireProof(!changed.has(path), "Overlapping repair paths");
      changed.set(path, i);
    }
  }
  for (const [i, packet] of packets.entries()) {
    for (const path of packet.testPaths)
      requireProof(!changed.has(path) || changed.get(path) === i, "Sibling changed a regression test");
  }
}

function prepare(cwd: string, state: string, packets: CandidatePacket[], grants: RepairGrant[]) {
  requireProof(Array.isArray(packets) && packets.length > 0 && packets.length <= 3 &&
    Array.isArray(grants) && grants.length === packets.length, "Expected one to three separately granted repairs");
  verifyEnvironment(cwd);
  const repairs = packets.map((packet, index) => {
    const repair = validateRepair(cwd, state, packet, grants[index]);
    const { grant, claim, policy, result, handoff } = repair;
    requireProof(Object.keys(packet).every(k =>
      ["handoff", "attempt", "regression", "testPaths", "testCommand", "offline", "isolated", "publication"].includes(k)) &&
      grant.caseReviewed === false && isDeepStrictEqual(grant.actions, ["prepare"]) &&
      result.severity === "low" && policy.areas[result.area].risk === "low" &&
      claim.dailyLimit === policy.dailyLimit && packets.length <= policy.dailyLimit &&
      grant.repository === grants[0].repository && grant.baseSha === grants[0].baseSha &&
      grant.day === grants[0].day && git(cwd, "cat-file", "-t", result.target.head) === "commit",
      "Expected a separately reviewed low-risk repair for issue #" + handoff.issue);
    return repair;
  });
  for (const id of ["issue", "fingerprint", "attempt"] as const)
    requireProof(new Set(repairs.map(r => r.claim[id])).size === repairs.length, "Duplicate repair " + id);
  verifyPaths(cwd, repairs, packets);
  return repairs;
}

function delta(cwd: string, parent: string, head: string) {
  return command(cwd, "git", ["diff-tree", "--no-commit-id", "-r", "--raw", "--no-abbrev", "-z",
    "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", parent, head, "--"]);
}

function build(cwd: string, state: string, repairs: Repair[]) {
  const { repository, baseSha, day } = repairs[0].grant;
  requireProof(git(cwd, "rev-parse", "refs/remotes/origin/main") === baseSha &&
    repairs.every(r => r.decide().action === "prepare"), "Repair policy or base changed");
  verifyClaims(cwd, state, repairs);
  // A disposable index and plumbing commands never check out candidate files,
  // run a merge driver, execute the attested test command, or move a ref.
  const dir = mkdtempSync(join(tmpdir(), "prs-repair-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const run = (args: string[], input?: string) => command(cwd, "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.ignoreCase=false", "-c", "core.splitIndex=false",
        "-c", "core.sparseCheckout=false", ...args], env, input).toString().trim();
    run(["read-tree", baseSha]);
    let head = baseSha;
    const timestamp = git(cwd, "show", "-s", "--format=%ct", baseSha);
    const identity = "PRS <prs@users.noreply.github.com> " + timestamp + " +0000";
    // Hosted checks belong to a head SHA. Separate new claims without exposing private attempt IDs.
    const batch = hash(JSON.stringify(repairs.map(r => r.result.target.attempt)));
    const members = repairs.map(({ result, grant, claim, handoffDigest, decision, diff }) => {
      const { issue, attempt, tree, head: original } = result.target;
      const expected = delta(cwd, baseSha, original);
      const fields = expected.toString().split("\0");
      requireProof(fields.length === diff.length * 2 + 1, "Hidden repair changes");
      const entries = diff.map(({ path }, i) => {
        const row = /^:(?:000000|100644) 100644 [a-f0-9]{40} ([a-f0-9]{40}) [AM]$/.exec(fields[i * 2]);
        requireProof(row && fields[i * 2 + 1] === path, "Unexpected repair delta");
        return "100644 " + row[1] + "\t" + path + "\0";
      });
      run(["update-index", "-z", "--index-info"], entries.join(""));
      const commitTree = run(["write-tree"]);
      const message = "Repair " + claim.fingerprint + "\n\nRefs #" + issue + ".\n\nRepair batch " + batch + "\n";
      const commit = run(["hash-object", "-t", "commit", "-w", "--stdin"],
        "tree " + commitTree + "\nparent " + head + "\nauthor " + identity + "\ncommitter " + identity + "\n\n" + message);
      requireProof(delta(cwd, head, commit).equals(expected), "Composed delta changed for issue #" + issue);
      head = commit;
      return {
        issue, attempt, head: original, tree, commit, commitTree, handoffDigest,
        grantDigest: hash(JSON.stringify({ ...grant, handoffDigest })), claimDigest: hash(JSON.stringify(claim)),
        evidenceDigest: result.evidenceDigest, profile: decision.profile!, fingerprint: claim.fingerprint as string,
        area: result.area, severity: result.severity,
      };
    });
    const preview = { version: 1 as const, repository, baseSha, day, head, tree: members.at(-1)!.commitTree, members };
    return { ...preview, digest: hash(JSON.stringify(preview)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Reconciliation only. An already-open PR will itself block a new live handoff.
export function composeLocalRepairs(cwd: string, state: string, packets: CandidatePacket[], grants: RepairGrant[]) {
  return build(cwd, state, prepare(cwd, state, packets, grants));
}

export type RepairComposition = ReturnType<typeof composeLocalRepairs>;

export async function composeRepairs(cwd: string, state: string, packets: CandidatePacket[], grants: RepairGrant[]) {
  const repairs = prepare(cwd, state, packets, grants);
  for (const { handoff } of repairs) {
    const live = await auditLive(cwd, handoff.observation, { independent: true });
    requireProof(live.action === "reuse" && "handoff" in live && isDeepStrictEqual(live.handoff, handoff),
      "Changed or dependent repair issue #" + handoff.issue);
  }
  verifyEnvironment(cwd);
  return build(cwd, state, repairs);
}
