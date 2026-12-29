import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveUsageRate } from "./token-usage-rate-catalog";
import { parsePricing } from "./token-usage-rate-sources";
import { loadUsageRates } from "./token-usage-rate-refresh";

const openai = `For requests with up to 272,000 input tokens, including cached input.
### Standard pricing data

| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-7-test | $3 | $15 | $0.15 | $3.75 | $7.50 | $6 | $22.50 | $0.30 | $7.50 | $15 |

### Fast pricing data
| gpt-7-test | $6 | $30 | $0.30 | $7.50 | $15 | $12 | $45 | $0.60 | $15 | $30 |`;
const claude = `## Model pricing
| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| --- | --- | --- | --- | --- | --- |
| Claude Sonnet 7.1 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.15 / MTok<sup>2</sup> | $15 / MTok |
| Claude Haiku 7.1 (for prompts up to 100,000 tokens) | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.10 / MTok | $5 / MTok |
| Claude Haiku 7.1 (for prompts over 100,000 tokens) | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.20 / MTok | $10 / MTok |`;
const copilot = `### OpenAI
| Model | Release status | Category | Tier | Threshold (input tokens) | Input | Cached input | Cache write | Output |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| GPT-7 Test | GA | Powerful | Default | ≤ 200K | $2 | $0.10 | $2.50 | $10 |
| GPT-7 Test | GA | Powerful | Long context | > 200K | $4 | $0.20 | $5 | $15 |
### Google
| Model | Release status | Category | Tier | Threshold (input tokens) | Input | Cached input | Output |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Gemini 7 Test | GA | Powerful | Default | Not applicable | $4 | $0.20 | $20 |`;
const now = "2026-12-30T09:00:00.000Z";
const input = { host: "codex" as const, provider: "openai", model: "gpt-7-test", observedAt: now,
  usage: { uncachedInputTokens: 1, cachedInputTokens: 272000, cacheWriteTokens: 0 } };
const homes: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "prs-rates-")); homes.push(home);
  return { home, host: input.host, now, fetcher: vi.fn(async () => new Response(openai)) };
}
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

describe("published rate tables", () => {
  it.each([
    ["codex", openai, "openai", "gpt-7-test", 272000, [3, 0.15, 3.75, 15]],
    ["codex", openai, "openai", "gpt-7-test", 272001, [6, 0.3, 7.5, 22.5]],
    ["claude-code", claude, "anthropic", "claude-sonnet-7-1", 100001, [3, 0.15, 3.75, 15]],
    ["claude-code", claude, "anthropic", "claude-haiku-7-1", 100001, [2, 0.2, 2.5, 10]],
    ["copilot", copilot, "github", "gpt-7-test", 200001, [4, 0.2, 5, 15]],
    ["copilot", copilot, "github", "gemini-7-test", 1000, [4, 0.2, undefined, 20]],
  ] as const)("reads %s pricing from table %#", (host, table, provider, model, tokens, expected) => {
    const rates = parsePricing(host, table, now);
    const result = resolveUsageRate({ ...input, host, provider, model, usage: { ...input.usage, cachedInputTokens: tokens - 1 } }, rates);
    if (result.status !== "resolved") throw new Error(result.reason);
    const prices = result.rateCard.perMillion;
    expect([prices.uncachedInputTokens, prices.cachedInputTokens, prices.cacheWriteTokens, prices.outputTokens]).toEqual(expected);
    expect(result.rateCard.retrievedAt).toBe(now);
    expect(resolveUsageRate({ ...input, host, provider, model, observedAt: "2026-12-29T23:59:59Z" }, rates).status).toBe("unpriced");
  });
  it("includes standard Codex rows from the separate category table", () => {
    const page = openai + `
### Grouped Pricing Table data
| Category | Model | Input | Output | Cached input | 30m write | 12h write |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | gpt-test-codex | $3 | $9 | $0.5 | - | - |`;
    expect(resolveUsageRate({ ...input, model: "gpt-test-codex" }, parsePricing("codex", page, now)))
      .toMatchObject({ rateCard: { perMillion: { outputTokens: 9, cacheWriteTokens: 0 } } });
  });
  it("honors dated Copilot promotions and rejects expired offers", () => {
    const page = copilot + `
### Microsoft
| Model | Release status | Category | Input | Cached input | Output |
| --- | --- | --- | --- | --- | --- |
| MAI Test[^promo] | GA | Powerful | $1 | $0.1 | $2 |

[^promo]: Promotional until January 1, 2027.`;
    const prices = parsePricing("copilot", page, now);
    const request = { ...input, model: "mai-test", host: "copilot" as const, provider: "github" };
    expect(resolveUsageRate(request, prices).status).toBe("resolved");
    expect(resolveUsageRate({ ...request, observedAt: "2027-01-01T00:00:00Z" }, prices).status).toBe("unpriced");
  });
  it("rejects changed column meanings, incomplete tier pairs and invalid amounts", () => {
    expect(() => parsePricing("codex", openai.replace("30m write", "24h write"), now)).toThrow();
    expect(() => parsePricing("codex", openai.replace("$3 ", "$-3 "), now)).toThrow();
    expect(() => parsePricing("copilot", copilot.split("| GPT-7 Test | GA | Powerful | Long")[0], now)).toThrow();
  });
});

describe("local price cache", () => {
  it("fetches a fixed public URL once, refreshes after 24 hours and preserves the last usable rates on errors", async () => {
    const f = fixture();
    const first = await loadUsageRates(f);
    expect(resolveUsageRate(input, first).status).toBe("resolved");
    expect(f.fetcher).toHaveBeenCalledWith("https://developers.openai.com/api/docs/pricing.md",
      { signal: expect.any(AbortSignal), redirect: "error" });
    const next = await loadUsageRates({ ...f, now: "2026-12-31T08:59:59.000Z" });
    expect(next).toEqual(first);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    const stale = { ...f, now: "2026-12-31T09:00:00.000Z" };
    f.fetcher.mockResolvedValueOnce(new Response("invalid")).mockRejectedValueOnce(new Error("offline"));
    expect(await loadUsageRates(stale)).toEqual(first);
    expect(await loadUsageRates(stale)).toEqual(first);
    expect(f.fetcher).toHaveBeenCalledTimes(3);
    f.fetcher.mockResolvedValueOnce(new Response(openai.replace("$22.50", "$24")));
    const refreshed = await loadUsageRates(stale);
    expect(resolveUsageRate({ ...input, observedAt: stale.now }, refreshed)).toMatchObject({
      rateCard: { perMillion: { outputTokens: 24 } },
    });
    expect(resolveUsageRate(input, refreshed)).toMatchObject({ rateCard: { perMillion: { outputTokens: 22.5 } } });
  });
  it("checks for a missing model before the ordinary refresh and never sends its name", async () => {
    const f = fixture();
    await loadUsageRates(f);
    const model = "gpt-new";
    f.fetcher.mockResolvedValueOnce(new Response(openai.replace("gpt-7-test", model)));
    const updated = await loadUsageRates({ ...f, models: new Set([model]), now: "2026-12-30T10:00:00.000Z" });
    expect(resolveUsageRate({ ...input, model }, updated).status).toBe("resolved");
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.fetcher.mock.calls)).not.toContain(model);
  });
  it("can still use the previous table offline if the latest cached page is damaged", async () => {
    const f = fixture();
    const first = await loadUsageRates(f);
    const next = { ...f, now: "2026-12-31T10:00:00.000Z" };
    await loadUsageRates(next);
    const file = join(f.home, ".cache/prs/token-prices/codex.json");
    const pages = JSON.parse(readFileSync(file, "utf8"));
    pages[0].text = "broken";
    writeFileSync(file, JSON.stringify(pages));
    expect(await loadUsageRates({ ...next, offline: true })).toEqual(first);
  });
  it("rejects oversized responses without overwriting usable cache entries", async () => {
    const f = fixture();
    const first = await loadUsageRates(f);
    f.fetcher.mockResolvedValueOnce(new Response(openai + " ".repeat(600000)));
    expect(await loadUsageRates({ ...f, now: "2026-12-31T11:00:00.000Z" })).toEqual(first);
  });
  it("survives a broken cache, HTTP errors and offline operation", async () => {
    const f = fixture();
    expect(await loadUsageRates({ ...f, offline: true })).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
    const valid = await loadUsageRates(f);
    expect(await loadUsageRates({ ...f, offline: true })).toEqual(valid);
    writeFileSync(join(f.home, ".cache/prs/token-prices/codex.json"), "{");
    f.fetcher.mockResolvedValueOnce(new Response(openai, { status: 503 }));
    expect(await loadUsageRates(f)).toEqual([]);
    expect(await loadUsageRates(f)).toEqual(valid);
  });
});
