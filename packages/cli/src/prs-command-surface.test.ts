import { describe, expect, it } from "vitest";
import { buildPrsInteractivePickerModel, parsePrsCommandSurfaceArgs, renderPrsCommandSurfaceHelp, routePrsCommandSurfaceAction } from "./prs-command-surface";

describe("agent-neutral /prs surface", () => {
  it.each([undefined, ""])("uses only independent action signals when login is %j", (currentLogin) => {
    const common = {
      number: 1, title: "Example", url: "https://example.test/1", author: "alice",
      assignees: ["alice"], labels: [], updatedAt: "2026-05-01T10:00:00Z",
    };
    const issue = { ...common, hasLinkedOpenPullRequest: false, hasPrsPlan: false };
    const planned = { ...issue, number: 2, hasPrsPlan: true };
    const ready = { ...issue, number: 3, labels: ["ready"] };
    expect(buildPrsInteractivePickerModel({
      kind: "issues", currentLogin, items: [issue, ready, planned, { ...planned, hasLinkedOpenPullRequest: true }],
    })).toEqual({ kind: "issues", items: [planned, ready] });

    const pr = {
      ...common, reviewRequestedFrom: ["alice"], headRefName: "fix/undefined-value",
      hasConflicts: false, hasFailedChecks: false, hasUnresolvedReviewComments: false, hasPrsTestSuggestions: false,
    };
    const failing = { ...pr, number: 2, hasFailedChecks: true };
    expect(buildPrsInteractivePickerModel({
      kind: "pull-requests", currentLogin, items: [pr, failing],
    })).toEqual({ kind: "pull-requests", items: [failing] });
  });

  it("routes the portable issue and PR flows", () => {
    expect(routePrsCommandSurfaceAction(parsePrsCommandSurfaceArgs(["issue", "42", "--jdi"]))).toMatchObject({
      skillName: "prs:issue", cliArgs: ["tool", "issue", "ready", "42", "--unattended", "--json"],
    });
    expect(routePrsCommandSurfaceAction(parsePrsCommandSurfaceArgs(["pr", "12"]))).toMatchObject({
      skillName: "prs:pr", cliArgs: ["tool", "pr", "ready", "12", "--json"],
    });
    expect(routePrsCommandSurfaceAction(parsePrsCommandSurfaceArgs(["finish"]))).toEqual({
      interaction: "direct", skillName: "prs:finish",
    });
  });

  it("does not expose retired review, observability, or cleanup families", () => {
    const help = renderPrsCommandSurfaceHelp();
    expect(help).not.toMatch(/review|observability|cleanup|provider|action/i);
    expect(() => parsePrsCommandSurfaceArgs(["review"])).toThrow("Usage:");
    expect(() => parsePrsCommandSurfaceArgs(["cleanup", "branches"])).toThrow("Usage:");
  });
});
