import { readPublicPage } from "./web-read.ts";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

interface CachedSearch {
  expiresAt: number;
  results: WebSearchResult[];
}

const cache = new Map<string, CachedSearch>();

export function clearWebSearchCache() {
  cache.clear();
}

function decodeXml(value: string) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function tag(block: string, name: string) {
  const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return match ? decodeXml(match[1]) : "";
}

export function parseBingRss(xml: string, limit = 6): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const match of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    if (results.length >= Math.max(1, Math.min(10, limit))) break;
    const block = match[1];
    const url = tag(block, "link");
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const title = tag(block, "title") || url;
    const snippet = tag(block, "description")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .slice(0, 400);
    seen.add(url);
    results.push({ title: title.slice(0, 200), url, snippet });
  }
  return results;
}

export async function searchWeb(
  query: string,
  limit = 6,
  signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const clean = query.trim();
  if (!clean) return [];
  const cappedLimit = Math.max(1, Math.min(10, Math.trunc(limit)));
  const key = clean.toLowerCase();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.results.slice(0, cappedLimit);
  const url = new URL("https://www.bing.com/search");
  url.searchParams.set("format", "rss");
  url.searchParams.set("cc", "us");
  url.searchParams.set("setlang", "en");
  url.searchParams.set("q", clean);
  const page = await readPublicPage(url.toString(), signal, {
    timeoutMs: 10_000,
    maxTextChars: 120_000,
    cacheTtlMs: 5 * 60_000,
  });
  const results = parseBingRss(page.text, cappedLimit);
  cache.set(key, { expiresAt: Date.now() + 5 * 60_000, results });
  if (cache.size > 120) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  return results.slice(0, cappedLimit);
}
