import type { UsageRateCard } from "@prs/contracts";
import { single, snapshot, tiers, type CatalogEntry, type Tier } from "./token-usage-rate-catalog";

export const sources = {
  codex: "https://developers.openai.com/api/docs/pricing.md",
  "claude-code": "https://platform.claude.com/docs/en/about-claude/pricing.md",
  copilot: "https://docs.github.com/api/article/body?pathname=/en/copilot/reference/copilot-billing/models-and-pricing",
};

type Prices = UsageRateCard["perMillion"];
type Row = { provider: string; model: string; prices: Prices; bound?: number; long?: boolean; expiresAt?: string };

function usd(cell: string): number {
  const match = /^\$(\d+(?:\.\d+)?)(?: \/ MTok(?:<sup>\d+<\/sup>)?)?$/.exec(cell);
  if (!match || !Number.isFinite(Number(match[1]))) throw new Error("Invalid USD rate");
  return Number(match[1]);
}

// Limit parsing to recognized tables and exact headers. Never read premium or batch rows as standard prices.
function table(section: string, header: string): string[][] {
  const rows: string[][] = [];
  let active = false;
  for (const line of section.split(/\r?\n/)) {
    if (!line.startsWith("|")) {
      if (active) break;
      continue;
    }
    const cells = line.trim().slice(1, -1).split("|").map(cell => cell.trim());
    if (!active) {
      active = cells.join("|") === header;
      continue;
    }
    if (!cells[0] || /^:?-+:?$/.test(cells[0])) continue;
    if (cells.length !== header.split("|").length) throw new Error("Incomplete price row");
    rows.push(cells);
  }
  return rows;
}

function openai(text: string): Row[] {
  const section = text.split("### Standard pricing data")[1]?.split(/^### /m)[0] ?? "";
  const limit = /up to ([\d,]+) input tokens, including cached input/.exec(text);
  const bound = Number(limit?.[1].replaceAll(",", ""));
  if (!Number.isSafeInteger(bound) || bound <= 0) throw new Error("Missing context threshold");
  const columns = ["input", "output", "cached input", "30m write", "12h write"];
  const header = ["Model", ...["Short", "Long"].flatMap(size => columns.map(col => size + " context " + col))];
  const rows: Row[] = [];
  for (const [name, ...cells] of table(section, header.join("|"))) {
    const model = name.replace(/ \(<\d+K context length\)$/, "");
    if (!/^gpt-[a-z0-9.-]+$/.test(model)) continue;
    for (const offset of [0, 5]) {
      const [input, output, cached, write] = cells.slice(offset);
      rows.push({ model, provider: "openai", bound, long: offset > 0, prices: {
        uncachedInputTokens: usd(input), outputTokens: usd(output),
        cachedInputTokens: cached === "-" ? undefined : usd(cached), cacheWriteTokens: write === "-" ? 0 : usd(write),
      } });
    }
  }
  for (const [model, input, output, cached] of table(section, "Model|Input|Output|Cached input")) {
    if (/^gpt-[a-z0-9.-]+$/.test(model)) rows.push({ provider: "openai", model, prices: {
      uncachedInputTokens: usd(input), outputTokens: usd(output), cachedInputTokens: cached === "-" ? undefined : usd(cached),
    } });
  }
  for (const [category, model, input, output, cached, write] of table(text, "Category|Model|Input|Output|Cached input|30m write|12h write")) {
    if (category === "Codex" && /^gpt-[a-z0-9.-]+$/.test(model)) rows.push({ provider: "openai", model, prices: {
      uncachedInputTokens: usd(input), outputTokens: usd(output), cachedInputTokens: cached === "-" ? undefined : usd(cached),
      cacheWriteTokens: write === "-" ? 0 : usd(write),
    } });
  }
  return rows;
}

function anthropic(text: string): Row[] {
  const section = text.split("## Model pricing")[1]?.split(/^## /m)[0] ?? "";
  const rows: Row[] = [];
  for (const [name, input, write, , cached, output] of table(section,
    "Model|Base input tokens|5m cache writes|1h cache writes|Cache hits and refreshes|Output tokens")) {
    const match = /^(Claude [a-zA-Z]+ \d+(?:\.\d+)?)(?: \(for prompts (up to|over) ([\d,]+) tokens\)| \(\[limited availability\]\(https:[^)]+\)\))?$/.exec(name);
    if (!match) continue;
    rows.push({ provider: "anthropic", model: match[1].toLowerCase().replace(/[ .]/g, "-"),
      bound: match[3] ? Number(match[3].replaceAll(",", "")) : undefined, long: match[2] === "over",
      prices: { uncachedInputTokens: usd(input), cachedInputTokens: usd(cached), cacheWriteTokens: usd(write), outputTokens: usd(output) } });
  }
  return rows;
}

function copilot(text: string): Row[] {
  const rows: Row[] = [];
  for (const [section, provider] of [["OpenAI", "openai"], ["Anthropic", "anthropic"], ["Google", "google"],
    ["xAI", "xai"], ["Moonshot AI", "moonshot-ai"], ["Microsoft", "microsoft"]]) {
    const body = text.split("### " + section + "\n")[1]?.split(/^### /m)[0] ?? "";
    const hasTier = provider !== "moonshot-ai" && provider !== "microsoft";
    const hasWrite = provider === "openai" || provider === "anthropic";
    const header = "Model|Release status|Category|" + (hasTier ? "Tier|Threshold (input tokens)|" : "") +
      "Input|Cached input|" + (hasWrite ? "Cache write|" : "") + "Output";
    for (const [label, , , ...cells] of table(body, header)) {
      const [tier, threshold] = hasTier ? cells.splice(0, 2) : ["Default", "Not applicable"];
      const [input, cached, write, output] = cells;
      const long = tier === "Long context";
      const bound = (long ? /^> (\d+)K$/ : /^≤ (\d+)K$/).exec(threshold);
      if ((!long && tier !== "Default") || (!bound && (long || threshold !== "Not applicable"))) throw new Error("Unknown Copilot tier");
      const promo = /\[\^([a-z0-9-]+)\]$/.exec(label);
      let expiresAt: string | undefined;
      if (promo) {
        const note = text.split("\n").find(line => line.startsWith(promo[0] + ":"));
        const end = note?.match(/until ([A-Z][a-z]+ \d{1,2}, \d{4})\./);
        if (!end) continue;
        expiresAt = new Date(end[1] + " UTC").toISOString();
      }
      const model = label.replace(promo?.[0] ?? "", "").toLowerCase().replaceAll(" ", "-");
      if (!/^[a-z0-9.-]+$/.test(model)) continue;
      rows.push({ provider, model, long, bound: bound ? Number(bound[1]) * 1000 : undefined, expiresAt,
        prices: { uncachedInputTokens: usd(input), cachedInputTokens: usd(cached),
          cacheWriteTokens: hasWrite ? (write === "Not applicable" ? 0 : usd(write)) : undefined,
          outputTokens: usd(hasWrite ? output : write) } });
    }
  }
  return rows;
}

export function parsePricing(host: CatalogEntry["host"], text: string, retrievedAt: string): CatalogEntry[] {
  const rows = { codex: openai, "claude-code": anthropic, copilot }[host](text.replaceAll("\r\n", "\n"));
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.long || seen.has(row.model)) throw new Error("Unexpected or duplicate price tier");
    seen.add(row.model);
    let rates: Tier[] = single(row.prices);
    if (row.bound !== undefined) {
      const next = rows[++i];
      if (!row.bound || !next?.long || next.model !== row.model || next.provider !== row.provider || next.bound !== row.bound) {
        throw new Error("Incomplete context tiers");
      }
      rates = tiers(row.bound, row.prices, next.prices);
    }
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.parse(retrievedAt)) continue;
    entries.push(snapshot(host, row.provider, row.model, rates, retrievedAt, sources[host], row.expiresAt));
  }
  if (!entries.length) throw new Error("No supported price table");
  return entries;
}
