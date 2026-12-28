import { batchBug, verifyBugBatch } from "../bug-batch";
import { outcomeBug } from "../bug-outcome";
import { reviewBug, mergeBug } from "../bug-merge";
import { candidateBug } from "../bug-candidate";
import { verifyBug } from "../bug-verification";
import { selectBug } from "../bug-selection";
import { auditLive } from "../bug-audit";
import { evaluateBugPolicy } from "../bug-policy";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BugObservationV1, BugHandoffV1 } from "@prs/contracts";
import { parseGitHubRepoFromRemote } from "../github-api";

export function decodeObservation(value: unknown, repository: string) {
  const parsed = BugObservationV1.safeParse(value);
  if (!parsed.success) throw Error("Invalid bug observation");
  if (parsed.data.repository !== repository) throw Error("Repository mismatch");
  return parsed.data;
}

export function runBug(args: string[], cwd: string) {
  const [phase, ...flags] = args;
  if (phase === "batch") return batchBug(flags, cwd);
  if (phase === "batch-verify") return verifyBugBatch(flags, cwd);
  if (phase === "outcome") return outcomeBug(flags, cwd);
  if (phase === "prepare") return candidateBug(flags, cwd);
  if (phase === "review") return reviewBug(flags, cwd);
  if (phase === "merge") return mergeBug(flags, cwd);
  if (phase === "verify") return verifyBug(flags, cwd);
  const { values, tokens } = parseArgs({
    args: flags,
    tokens: true,
    options: {
      file: { type: "string" },
      ...(phase === "select"
        ? {
            claim: { type: "boolean" as const },
            grant: { type: "string" as const },
            "state-dir": { type: "string" as const },
          }
        : {}),
      json: { type: "boolean" },
    },
  });
  if (!values.file || !values.json || tokens.length !== Object.keys(values).length)
    throw Error("Expected --file <path> --json");
  let input;
  try {
    input = JSON.parse(readFileSync(values.file, "utf8"));
  } catch {
    throw Error("Cannot read bug input");
  }
  const { owner, repo } = parseGitHubRepoFromRemote(cwd);
  const repository = owner + "/" + repo;
  if (phase === "select") {
    const state = values["state-dir"],
      grant = values.grant;
    if (values.claim && typeof state === "string" && typeof grant === "string")
      return selectBug(cwd, repository, input, { state, grant });
    if (values.claim || state || grant) throw Error("Claim requires grant and state directory");
    return selectBug(cwd, repository, input);
  }
  if (phase === "audit") return auditLive(cwd, decodeObservation(input, repository));
  if (phase === "policy") {
    if (input?.policy?.repository !== repository) throw Error("Repository mismatch");
    return evaluateBugPolicy(input.policy, input.grant, input.observation, input.diff);
  }
  if (phase !== "validate") throw Error("Unknown bug phase");
  const handoff = BugHandoffV1.safeParse(input);
  const observation = decodeObservation(handoff.success ? handoff.data.observation : input, repository);
  return {
    status: "valid",
    kind: handoff.success ? "handoff" : "observation",
    repository,
    source: observation.source,
  };
}
