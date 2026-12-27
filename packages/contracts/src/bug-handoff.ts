import { z } from "zod";

export const bugRepository = z.string().regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/i);
export const bugSha = z.string().regex(/^[a-f0-9]{40}$/);
export const bugDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const bugKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,95}$/);
export const bugRef = z.string().regex(/^(?:fixture:[a-z0-9_-]{1,80}|sha256:[a-f0-9]{64})$/);
const issue = z.int().positive();
const common = {
  version: z.literal(1), repository: bugRepository, baseSha: bugSha,
  observedAt: z.iso.datetime(), area: bugKey, fingerprint: bugKey,
  severity: z.enum(["low", "medium", "high", "critical"]),
  evidence: z.array(bugRef).min(1).max(16),
};

export const BugObservationV1 = z.discriminatedUnion("source", [
  z.strictObject({ ...common, source: z.literal("github"), issue }),
  z.strictObject({
    ...common, source: z.literal("monitor"), issue: issue.optional(),
    release: bugSha, count: z.int().positive(), coverage: z.enum(["complete","unknown"]),
    start: z.iso.datetime(), end: z.iso.datetime(),
  }),
]).refine(o => o.source === "github" ||
  (Date.parse(o.start) < Date.parse(o.end) && Date.parse(o.end) <= Date.parse(o.observedAt)));

export const BugHandoffV1 = z.strictObject({
  version: z.literal(1), observation: BugObservationV1, issue,
  specDigest: bugDigest, planDigest: bugDigest, evidenceDigest: bugDigest,
}).refine(({observation:o,issue}) =>
  (o.issue === undefined || o.issue === issue) && (o.source === "github" || o.coverage === "complete"));

export type BugObservation = z.infer<typeof BugObservationV1>;
export type BugHandoff = z.infer<typeof BugHandoffV1>;
