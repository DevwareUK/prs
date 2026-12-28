import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createGitHubRepositoryForge } from "./github";
import { readyPullRequestTool, type PrReadyRunCommandResult } from "./pr-ready-tool";

function ok(stdout = ""): PrReadyRunCommandResult {
  return { status: 0, stdout, stderr: "" };
}

describe("deterministic PR readiness", () => {
  function prepare(runCommand: (command: string, args: string[]) => PrReadyRunCommandResult) {
    const repoRoot = mkdtempSync(join(tmpdir(), "prs-pr-ready-"));
    const forge = createGitHubRepositoryForge(repoRoot);
    forge.fetchPullRequestDetails = async () => ({
      number: 12, title: "Portable flow", body: "", url: "https://example.test/pr/12",
      baseRefName: "main", headRefName: "feature/portable", headSha: "abc", isDraft: false,
    });
    forge.fetchPullRequestChecks = async () => [{ name: "test", status: "completed", conclusion: "success" }];
    forge.fetchPullRequestIssueComments = async () => [];
    forge.fetchPullRequestReviewThreads = undefined;
    forge.fetchPullRequestReviewComments = async () => [];
    return readyPullRequestTool({
      repoRoot, prNumber: 12, forge,
      buildCommand: ["pnpm", "build"],
      prReadiness: { commands: [{ name: "build", command: ["pnpm", "build"] }] },
      ensureCleanWorkingTree: vi.fn(),
      ensureVerificationCommandAvailable: vi.fn(),
      runCommand,
    });
  }

  it("stops before worktree inspection or removal when checkout reports no path", async () => {
    const runCommand = vi.fn((_command: string, args: string[]) =>
      args.includes("checkout")
        ? { status: 128, stderr: "branch is already used by worktree", stdout: "" }
        : ok()
    );
    await expect(prepare(runCommand)).rejects.toThrow(/Failed to check out PR branch.*already used by worktree/);
    expect(runCommand.mock.calls.some(([, args]) => args.includes("status") || args.includes("remove"))).toBe(false);
  });

  it("leaves a blocking worktree with local changes intact", async () => {
    const runCommand = vi.fn((_command: string, args: string[]) => {
      if (args.includes("checkout")) {
        return { status: 128, stderr: "branch already checked out at '/tmp/other tree'", stdout: "" };
      }
      if (args.includes("status")) return ok(" M changed.ts");
      return ok();
    });
    await expect(prepare(runCommand)).rejects.toThrow(/uncommitted changes/);
    expect(runCommand).toHaveBeenCalledWith("git", ["-C", "/tmp/other tree", "status", "--porcelain"]);
    expect(runCommand.mock.calls.some(([, args]) => args.includes("remove"))).toBe(false);
  });

  it("blocks local validation when merging the base produces conflicts", async () => {
    const runCommand = vi.fn((_command: string, args: string[]) => {
      if (args.includes("merge-base") || args.includes("merge")) {
        return { status: 1, stderr: "conflict", stdout: "" };
      }
      return ok("base-tip");
    });
    expect(await prepare(runCommand)).toMatchObject({
      status: "blocked", reason: "merge-conflicts", nextAction: "resolve-conflicts",
      baseSync: { status: "blocked", baseTip: "base-tip", remoteRef: "origin/main" },
      localReadiness: { status: "skipped", steps: [] },
    });
    expect(runCommand.mock.calls.some(([command]) => command === "pnpm")).toBe(false);
  });

  it("checks out, syncs, validates, and records hosted context without model output", async () => {
    const result = await prepare((command, args) => {
      if (command === "git" && args.includes("origin/main")) return ok("abc\n");
      return ok();
    });

    expect(result).toMatchObject({
      status: "ready",
      branchName: "feature/portable",
      baseSync: { status: "up-to-date" },
      localReadiness: { status: "passed" },
      prContext: { checks: { status: "available", failed: [], pending: [] } },
    });
    expect(result).not.toHaveProperty("tokenUsage");
    expect(result.prContext).not.toHaveProperty("testSuggestions");
    expect(JSON.parse(readFileSync(result.metadataFilePath, "utf8"))).not.toHaveProperty("tokenUsage");
  });
});
