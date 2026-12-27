import { z } from "zod";
import { bugDigest, bugKey, bugRepository, bugSha } from "./bug-handoff";

const file = z
  .string()
  .regex(/^[a-zA-Z0-9_.@+-]+(?:\/[a-zA-Z0-9_.@+-]+)*$/)
  .refine((p) => !p.split("/").some((s) => s === "." || s === ".." || s.toLowerCase() === ".git"));
const pattern = z.string().refine((s) => file.safeParse(s.replace(/\/\*\*$/, "")).success);
const account = z.string().regex(/^[a-z0-9][a-z0-9-]*(?:\[bot\])?$/i);
export const BugPolicyV1 = z.strictObject({
  version: z.literal(1),
  repository: bugRepository,
  enabled: z.boolean().default(false),
  autoMerge: z.boolean().default(false),
  timeZone: z.string().refine((zone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }),
  dailyLimit: z.int().positive(),
  areas: z.record(
    bugKey,
    z.strictObject({
      risk: z.enum(["low", "medium", "high"]),
      paths: z.array(pattern).min(1),
      profile: bugKey,
    }),
  ),
  deniedPaths: z.array(pattern),
  reviewers: z.array(account),
  verification: z
    .strictObject({
      checkApp: account,
      verificationWorker: z.string().regex(/^[-a-z0-9./_:]+@sha256:[a-f0-9]{64}$/),
      verificationPolicy: bugDigest,
      requiredChecks: z.array(bugKey).min(1),
      maxAgeSeconds: z.int().positive(),
    })
    .optional(),
});
export type BugPolicy = z.infer<typeof BugPolicyV1>;
export const BugGrant = z.strictObject({
  repository: bugRepository,
  day: z.iso.date(),
  issue: z.int().positive(),
  baseSha: bugSha,
  actions: z.array(z.enum(["prepare", "verify", "merge", "publish", "close", "reopen"])),
  caseReviewed: z.boolean(),
  handoffDigest: bugDigest.optional(),
});
export const BugDiff = z
  .array(
    z
      .strictObject({
        path: file,
        previousPath: file.optional(),
        status: z.enum(["added", "modified", "renamed", "deleted", "mode"]),
      })
      .refine((row) => (row.status === "renamed") === (row.previousPath !== undefined)),
  )
  .min(1);
