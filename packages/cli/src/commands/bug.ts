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
  const { values, tokens } = parseArgs({
    args: flags,
    tokens: true,
    options: {
      file: { type: "string" },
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
