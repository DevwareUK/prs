import { z } from "zod";
import { bugRepository, bugSha, bugKey, bugRef } from "./bug-handoff";
const identity = {
  repository: bugRepository,
  issue: z.int().positive(),
  fixSha: bugSha,
  fingerprint: bugKey,
  criterion: bugKey,
};
const date = z.iso.datetime();
const method = z.enum(["reproduction", "acceptance-test"]);
const common = {
  version: z.literal(1),
  ...identity,
  start: date,
  end: date,
  observedAt: date,
  evidence: bugRef,
};
export const BugOutcomeV1 = z
  .discriminatedUnion("source", [
    z.strictObject({
      ...common,
      source: z.literal("monitor"),
      release: bugSha,
      included: z.boolean(),
      coverage: z.enum(["complete", "unknown"]),
      result: z.enum(["pass", "fail", "unknown", "rollback"]),
    }),
    z.strictObject({
      ...common,
      source: z.literal("github"),
      method,
      result: z.enum(["pass", "fail", "unknown"]),
    }),
  ])
  .refine((o) => Date.parse(o.start) < Date.parse(o.end) && Date.parse(o.end) <= Date.parse(o.observedAt));
export const BugOutcomePolicy = z.strictObject({ manual: z.array(method).default([]) });
export const BugOutcomeBinding = z.strictObject({
  ...identity,
  since: date,
  state: z.enum(["proposed", "merged", "deployed", "verified", "recurrent", "unverified", "unknown"]),
});
