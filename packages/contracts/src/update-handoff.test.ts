import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UpdateHandoff } from "./update-handoff";

const fixture = JSON.parse(readFileSync("docs/examples/update-handoff.json", "utf8"));

describe("update handoff v1", () => {
  it("accepts the complete input contract", () => {
    expect(UpdateHandoff.parse(fixture)).toEqual(fixture);
  });

  it.each([
    { version: 2 }, { baseSha: "db5844" }, { coverageSha256: "unchecked" },
    { repository: "other" }, { merge: true }, { schedule: "daily" },
  ])("rejects malformed identity or injected authority %j", change => {
    expect(UpdateHandoff.safeParse({ ...fixture, ...change }).success).toBe(false);
  });

  it.each([
    { issueKey: "" }, { path: "../package.json" }, { owner: " " }, { releasePath: "" },
    { compatibilityEvidence: "" }, { state: "ready" }, { deploy: true }, { risk: "safe" },
  ])("rejects invalid proposal %j", change => {
    const updates = [{ ...fixture.updates[0], ...change }];
    expect(UpdateHandoff.safeParse({ ...fixture, updates }).success).toBe(false);
  });
});
