import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogEntry } from "./token-usage-rate-catalog";
import { parsePricing, sources } from "./token-usage-rate-sources";

const day = 24 * 60 * 60 * 1000;
const maxBytes = 512 * 1024;
type Page = { retrievedAt: string; text: string };
type Options = {
  host: CatalogEntry["host"]; home: string; now: string; offline?: boolean; fetcher?: typeof fetch;
  models?: ReadonlySet<string>;
  warn?: (message: string) => void;
};

async function download(url: string, fetcher: typeof fetch): Promise<string> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(3000), redirect: "error" });
  if (!response.ok || !response.body) throw new Error("Could not retrieve pricing");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Price table is too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function save(dir: string, file: string, pages: Page[]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, randomUUID() + ".tmp");
  try {
    writeFileSync(temp, JSON.stringify(pages), { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function loadUsageRates({ home, host, now, offline, models, fetcher = fetch, warn }: Options): Promise<CatalogEntry[]> {
  const dir = join(home, ".cache", "prs", "token-prices");
  const file = join(dir, host + ".json");
  const pages: { page: Page; entries: CatalogEntry[] }[] = [];
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4 * maxBytes) throw new Error("Invalid price cache");
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(data)) throw new Error("Invalid price cache");
    for (const page of data.slice(0, 2)) {
      if (typeof page?.text !== "string" || Buffer.byteLength(page.text) > maxBytes ||
          typeof page.retrievedAt !== "string" || !Number.isFinite(Date.parse(page.retrievedAt)) ||
          new Date(page.retrievedAt).toISOString() !== page.retrievedAt || Date.parse(page.retrievedAt) > Date.parse(now)) continue;
      try {
        const { text, retrievedAt } = page;
        pages.push({ page: { text, retrievedAt }, entries: parsePricing(host, text, retrievedAt) });
      } catch {
        // A damaged page must not hide the other snapshot.
      }
    }
  } catch {
    // Missing or corrupt local data is a cache miss.
  }
  const cached = pages.flatMap(item => item.entries);
  const latest = pages[0];
  if (offline) return cached;
  if (latest && Date.parse(now) - Date.parse(latest.page.retrievedAt) < day) {
    const available = new Set(latest.entries
      .filter(entry => entry.cards.some(card => !card.expiresAt || Date.parse(now) < Date.parse(card.expiresAt)))
      .flatMap(entry => entry.aliases));
    if (!models || [...models].every(model => available.has(model))) return cached;
  }
  try {
    const page = { retrievedAt: now, text: await download(sources[host], fetcher) };
    const fresh = parsePricing(host, page.text, now);
    // Retain the preceding table for sessions spanning a refresh.
    try { save(dir, file, latest ? [page, latest.page] : [page]); }
    catch { warn?.("Price cache could not be saved. Using downloaded prices for this capture."); }
    return [...fresh, ...cached];
  } catch {
    warn?.(cached.length ? "Price refresh failed. Using cached prices where applicable." : "Price refresh failed. No local prices are available.");
    return cached;
  }
}
