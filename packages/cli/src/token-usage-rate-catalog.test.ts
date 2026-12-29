import { describe, expect, it } from "vitest";
import { resolveUsageRate, snapshot, tiers } from "./token-usage-rate-catalog";

const input = { host: "codex" as const, provider: "openai", model: "gpt-5.6",
  observedAt: "2026-09-09T01:00:00Z", usage: { uncachedInputTokens: 5, cachedInputTokens: 4, cacheWriteTokens: 1 } };
const entry = snapshot("codex", "openai", "gpt-5.6-sol",
  tiers(10, { outputTokens: 3 }, { outputTokens: 7 }), "2026-09-08T10:00:00Z", "https://example.com/pricing");

describe("local rate resolution", () => {
  it("never uses a bundled price when the cache is empty", () => {
    expect(resolveUsageRate(input, []).status).toBe("unpriced");
  });
  it("resolves a documented alias using all input buckets and inclusive boundaries", () => {
    expect(resolveUsageRate(input, [entry])).toMatchObject({ status: "resolved", model: { name: "gpt-5.6-sol" },
      context: { tier: "default", tokens: 10 }, rateCard: { perMillion: { outputTokens: 3 } } });
    expect(resolveUsageRate({ ...input, usage: { ...input.usage, cacheWriteTokens: 2 } }, [entry]))
      .toMatchObject({ context: { tier: "long", tokens: 11 }, rateCard: { perMillion: { outputTokens: 7 } } });
  });
  it("rejects mismatched hosts, providers, partial identifiers, pre-snapshot dates and incomplete context", () => {
    for (const override of [{ host: "copilot" as const }, { provider: "github" }, { model: "gpt-5.6-so" },
      { observedAt: "2026-09-07T23:59:59Z" }, { usage: { uncachedInputTokens: 1 } }]) {
      expect(resolveUsageRate({ ...input, ...override }, [entry]).status).toBe("unpriced");
    }
  });
});
