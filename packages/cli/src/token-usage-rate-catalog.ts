import { TokenUsage, UsageEvent, UsageRateCard } from "@prs/contracts";

export type UsageRateResolution =
  | {
      status: "resolved";
      model: NonNullable<UsageEvent["model"]>;
      context: NonNullable<UsageEvent["context"]>;
      rateCard: UsageRateCard;
    }
  | {
      status: "unpriced";
      model: NonNullable<UsageEvent["model"]>;
      reason: string;
    };

type Prices = UsageRateCard["perMillion"];
export type Tier = UsageRateCard["contextTier"] & { prices: Prices };
export type CatalogEntry = {
  host: UsageEvent["host"];
  provider: string;
  observedProviders: readonly string[];
  canonicalModel: string;
  aliases: readonly string[];
  cards: readonly UsageRateCard[];
};

export const single = (prices: Prices): Tier[] => [{ name: "default", minTokens: 0, prices }];
export const tiers = (threshold: number, standard: Prices, long: Prices): Tier[] => [
  { name: "default", minTokens: 0, maxTokens: threshold, prices: standard },
  { name: "long", minTokens: threshold + 1, prices: long },
];

export function snapshot(host: UsageEvent["host"], provider: string, model: string, modelTiers: readonly Tier[],
  retrievedAt: string, sourceUrl: string, expiresAt?: string): CatalogEntry {
  const source = host === "copilot" ? "github-copilot" : provider;
  const aliases = [model];
  if (host === "codex" && model === "gpt-5.6-sol") aliases.push("gpt-5.6");
  if (host === "claude-code") {
    const dated: Record<string, string> = {
      "claude-opus-4-5": "20251101", "claude-sonnet-4-5": "20250929", "claude-haiku-4-5": "20251001",
    };
    if (dated[model]) aliases.push(`${model}-${dated[model]}`);
  }
  return {
    host, provider, canonicalModel: model, aliases,
    observedProviders: host === "copilot" ? [provider, "github", "github-copilot"] : [provider],
    cards: modelTiers.map(({ prices, ...contextTier }) => UsageRateCard.parse({
      id: `${source}:${model}:${retrievedAt}:${contextTier.name}`,
      provider, model, currency: "USD", sourceUrl, retrievedAt, expiresAt,
      effectiveAt: retrievedAt.slice(0, 10) + "T00:00:00Z",
      contextTier, reasoningBilling: "included-in-output", perMillion: prices,
    })),
  };
}

function contextTokens(usage: TokenUsage): number | undefined {
  const buckets = [usage.uncachedInputTokens, usage.cachedInputTokens, usage.cacheWriteTokens];
  if (buckets.some(value => value === undefined)) return undefined;
  const total = buckets.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  return Number.isSafeInteger(total) ? total : undefined;
}

export function resolveUsageRate(input: {
  host: UsageEvent["host"];
  provider: string;
  model: string;
  usage: TokenUsage;
  observedAt: string;
}, catalog: readonly CatalogEntry[]): UsageRateResolution {
  const nativeModel = { provider: input.provider, name: input.model };
  const provider = input.provider.trim().toLowerCase();
  const observed = Date.parse(input.observedAt);
  const matches = (candidate: CatalogEntry) => candidate.host === input.host
    && candidate.observedProviders.includes(provider)
    && candidate.aliases.includes(input.model);
  const applicable = (rate: UsageRateCard) => observed >= Date.parse(rate.effectiveAt)
    && (rate.expiresAt === undefined || observed < Date.parse(rate.expiresAt));
  const current = (candidate: CatalogEntry) => matches(candidate) && candidate.cards.some(applicable);
  const entry = catalog.find(current);
  if (!entry && catalog.some(matches)) return {
    status: "unpriced", model: nativeModel, reason: "No applicable rate card for the observed context and date.",
  };
  if (!entry) return { status: "unpriced", model: nativeModel, reason: `No cached price for ${input.host} model: ${input.model}` };
  const tokens = contextTokens(input.usage);
  const bounded = entry.cards.some(candidate => candidate.contextTier.minTokens > 0 || candidate.contextTier.maxTokens !== undefined);
  if (bounded && tokens === undefined) return {
    status: "unpriced",
    model: { provider: entry.provider, name: entry.canonicalModel },
    reason: "Context tier is unknown because one or more input token buckets are missing.",
  };
  const rateCard = entry.cards.find(candidate => (tokens === undefined || (tokens >= candidate.contextTier.minTokens
    && (candidate.contextTier.maxTokens === undefined || tokens <= candidate.contextTier.maxTokens)))
    && applicable(candidate));
  if (!rateCard) return {
    status: "unpriced",
    model: { provider: entry.provider, name: entry.canonicalModel },
    reason: "No applicable rate card for the observed context and date.",
  };
  return {
    status: "resolved",
    model: { provider: entry.provider, name: entry.canonicalModel },
    context: { tier: rateCard.contextTier.name, ...(tokens === undefined ? {} : { tokens }) },
    rateCard,
  };
}
