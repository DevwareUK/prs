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
  securityBatch: z.strictObject({
    tree: z.string().regex(/^[a-f0-9]{40}$/),
    policySha256: z.string().regex(/^[a-f0-9]{64}$/),
    issueKeys: z.array(update.shape.issueKey).nonempty()
      .refine(keys => keys.every((key, i) => !i || keys[i - 1] < key)),
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  }).optional(),
});
export type UpdateProposal = z.infer<typeof update>;

// Site signers and independent reviewers must agree on field order and
// normalisation. Validate both forms and exclude only the detached signature.
const signingInput = UpdateHandoff.extend({
  securityBatch: UpdateHandoff.shape.securityBatch.unwrap().partial({ signature: true }),
});
export function securitySigningPayload(input: unknown) {
  const handoff = signingInput.parse(input);
  return JSON.stringify({ ...handoff, securityBatch: { ...handoff.securityBatch, signature: undefined } });
}
