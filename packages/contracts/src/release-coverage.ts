import { z } from "zod";
import { UpdateHandoff } from "./update-handoff";

const text = z.string().trim().min(1);
const timestamp = z.iso.datetime({ offset: true });
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i);
const count = z.number().int().nonnegative();
const lockfileScope = z.object({
  ecosystem: text,
  path: text.refine(
    value => !value.includes("\\") && value.split("/").every(part => part && part !== "." && part !== ".."),
    "Expected a repository-relative lockfile path",
  ),
});
const gap = z.object({
  scope: text,
  reason: text,
  detail: text,
});
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const LockProof = z.strictObject({
  baseSha256: sha256,
  candidateSha256: sha256,
  solverVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  solverSha256: sha256.optional(),
}).refine(value => value.baseSha256 !== value.candidateSha256);
export type LockProof = z.infer<typeof LockProof>;
const inventoryGap = gap.extend({
  impact: z.enum(["infrastructure", "composer-patches"]).optional(),
  packages: z.array(text).nonempty().optional(),
});
const job = z.object({
  status: z.enum(["active", "paused", "unknown"]),
  evidence: text,
});
const finding = z.object({
  package: text,
  lockedVersion: text,
  targetVersion: text,
  status: z.enum(["compatible", "held", "scheduled"]),
  evidence: text,
  schedule: z.object({ preparation: job.optional(), deployment: job.optional() }).optional(),
});
const observation = lockfileScope.extend({
  repository: text,
  revision,
  observedAt: timestamp,
  sources: z.array(z.url({ protocol: /^https?$/ })),
  resultRef: text,
  checkedCount: count,
  gaps: z.array(gap),
});

// Each row describes a vendor interval and the complete site scan for this lock.
// Unknown endpoints and incomplete scans are representable, but never eligible.
export const SecurityFinding = z.strictObject({
  package: text,
  manifest: lockfileScope.shape.path,
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,119}$/),
  source: z.url({ protocol: /^https$/ }),
  severity: text.regex(/^[a-zA-Z0-9 ._-]{1,64}$/),
  affectedFrom: text.nullable(),
  fixedFrom: text.nullable(),
  fixedUntil: text.nullable(),
  scanSha256: sha256.nullable(),
  occurrences: z.array(z.strictObject({
    path: lockfileScope.shape.path,
    role: z.enum(["production", "development", "bundled"]),
    installed: text,
    candidate: text.nullable(),
  })),
});
export type SecurityFinding = z.infer<typeof SecurityFinding>;

export const ReleaseCoverageEvidence = z.object({
  version: z.literal(1),
  baseline: z.object({ repository: text, ref: text, revision }),
  startedAt: timestamp,
  workspaces: z.array(z.strictObject({
    path: lockfileScope.shape.path,
    location: text,
    target: lockfileScope.shape.path,
    name: text,
    version: text,
  })).optional(),
  heldProposals: z.array(UpdateHandoff.shape.updates.element.refine(item => item.exclusions.length > 0)).optional(),
  inventoryGaps: z.array(inventoryGap).default([]),
  lockfiles: z.array(lockfileScope.extend({ packageCount: count.nullable(), proof: LockProof.optional() })),
  observations: z.array(z.discriminatedUnion("kind", [
    observation.extend({ kind: z.literal("release"), findings: z.array(finding) }),
    observation.extend({ kind: z.literal("advisory"), security: z.array(SecurityFinding).optional() }),
  ])),
});
