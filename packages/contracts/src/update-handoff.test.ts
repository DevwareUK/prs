import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UpdateHandoff, securitySigningPayload } from "./update-handoff";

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

it("requires exact candidate identity and rejects injected security authority", () => {
  const batch = { tree: "a".repeat(40), policySha256: "b".repeat(64), issueKeys: ["fix"], signature: "a".repeat(86) + "==" };
  const parse = (securityBatch: object) => UpdateHandoff.safeParse({ ...fixture, securityBatch }).success;
  expect(parse(batch)).toBe(true);
  for (const change of [{ tree: "main" }, { policySha256: "" }, { issueKeys: ["fix", "fix"] }, { signature: "" }, { trusted: true }])
    expect(parse({ ...batch, ...change })).toBe(false);
});

it("uses one signing payload regardless of input property order and includes every proposal", () => {
  const batch = { issueKeys: ["fix"], policySha256: "b".repeat(64), tree: "a".repeat(40) };
  const payload = securitySigningPayload({ securityBatch: batch, ...fixture });
  expect(JSON.parse(payload)).toEqual({ ...fixture, securityBatch: batch });
  expect(payload).toBe(securitySigningPayload({ ...fixture, securityBatch: { ...batch, signature: "a".repeat(86) + "==" } }));
  expect(payload).not.toBe(securitySigningPayload({ ...fixture, updates: [], securityBatch: batch }));
});
