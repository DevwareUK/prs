#!/usr/bin/env node
import { runBug } from "./commands/bug";
import { getDefaultRepoRoot, getIssuePullRequestLinks, getIssueTracker } from "./cli-context";
import { contextIssueTool } from "./issue-context-tool";
import { listIssuesTool } from "./issue-list-tool";

const phases = ["validate", "audit", "policy", "select", "prepare", "batch", "batch-verify", "verify", "outcome"];

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(
      [
        "prs bug " + phases.join("|") + " --file FILE [flags] --json",
        "prs tool issue context NUMBER --json",
        "prs tool issue list [--actionable] --json",
      ].join("\n"),
    );
    return;
  }
  const [command, group, action, value, last] = args;
  const repoRoot = getDefaultRepoRoot();
  if (command === "bug" && phases.includes(group)) {
    console.log(JSON.stringify(await runBug(args.slice(1), repoRoot)));
    return;
  }
  if (command === "tool" && group === "issue") {
    if (
      args.length === 5 &&
      action === "context" &&
      last === "--json" &&
      /^[1-9][0-9]*$/.test(value) &&
      Number.isSafeInteger(Number(value))
    ) {
      console.log(
        JSON.stringify(
          await contextIssueTool({
            issueNumber: Number(value),
            tracker: getIssueTracker(repoRoot),
            links: getIssuePullRequestLinks(repoRoot),
          }),
        ),
      );
      return;
    }
    if (
      action === "list" &&
      ((args.length === 4 && value === "--json") ||
        (args.length === 5 && value === "--actionable" && last === "--json"))
    ) {
      console.log(JSON.stringify(await listIssuesTool({ actionable: value === "--actionable", repoRoot })));
      return;
    }
  }
  throw Error("Command not available in the PR-only toolkit");
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "PRS toolkit failed");
  process.exitCode = 1;
});
