import { z } from "zod";

const text = z.string().trim().min(1).regex(/^[^\p{Cc}]+$/u);
const update = z.strictObject({
  issueKey: text.regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/),
  owner: text,
  releasePath: text,
  ecosystem: text,
  path: text.refine(value => !value.includes("\\") &&
    value.split("/").every(part => part && part !== "." && part !== "..")),
  package: text,
  lockedVersion: text,
  targetVersion: text,
  compatibilityEvidence: text,
  risk: z.enum(["compatible", "major", "migration", "security", "unknown"]),
  exclusions: z.array(text),
  state: z.enum(["pending", "open", "merged", "deployed", "unknown"]),
});

export const UpdateHandoff = z.strictObject({
  version: z.literal(1),
  repository: text.regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
  coverageSha256: z.string().regex(/^[0-9a-f]{64}$/),
  updates: z.array(update),
});
export type UpdateProposal = z.infer<typeof update>;
