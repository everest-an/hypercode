import { randomUUID } from "node:crypto";

export type SearchImage = {
  url: string;
  thumbnail?: string;
  title?: string;
  creator?: string;
  license?: string;
  source?: string;
  landing?: string;
  kind: "logo" | "page" | "search";
};

const USER_AGENT = "HyperCode/1.0 (+https://awareliquid.ai)";
const OPENVERSE = "https://api.openverse.org/v1/images/";
type FetchLike = typeof fetch;
type ImageSearchResult = {
  id: string;
  query: string;
  domain: string | undefined;
  images: SearchImage[];
  note: string;
};
const imageCache = new Map<string, { expiresAt: number; result: ImageSearchResult }>();

function imageCacheTtl() {
  const raw = Number(process.env.IMAGE_SEARCH_CACHE_MS ?? 10 * 60_000);
  return Number.isFinite(raw) ? Math.max(0, Math.min(3_600_000, raw)) : 600_000;
}

export function clearImageSearchCache() {
  imageCache.clear();
}

function publicHost(value: string | undefined) {
  if (!value) return;
  const host = value
    .trim()
    .replace(/^https?:\/\//i, "")
    .split("/")[0]
    ?.split(":")[0]
    ?.toLowerCase();
  if (!host) return;
  if (host === "localhost" || host.endsWith(".local")) return;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(host))
    return;
  return host;
}

function domainFromQuery(query: string) {
  const match = query.match(
    /(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:\/[^\s]*)?/i,
  );
  return publicHost(match?.[1]);
}

function absolute(value: string | undefined, base?: string) {
  if (!value) return;
  try {
    const url = new URL(value, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    return url.toString();
  } catch {
    return;
  }
}

async function get(url: string, timeout = 8_000, fetchImpl: FetchLike = fetch) {
  const response = await fetchImpl(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/json" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function logo(domain: string, fetchImpl: FetchLike = fetch): Promise<SearchImage | undefined> {
  const url = `https://logo.clearbit.com/${encodeURIComponent(domain)}`;
  try {
    const response = await fetchImpl(url, {
      method: "HEAD",
      headers: { "User-Agent": USER_AGENT },
      redirect: "follow",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return;
    return { url, title: domain, kind: "logo", source: "Clearbit" };
  } catch {
    return;
  }
}

function metaImage(html: string, base: string) {
  const patterns = [
    /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image(?::src)?["']/i,
  ];
  for (const pattern of patterns) {
    const value = html.match(pattern)?.[1];
    const url = absolute(value, base);
    if (url) return url;
  }
}

async function pageImage(
  domain: string,
  fetchImpl: FetchLike = fetch,
): Promise<SearchImage | undefined> {
  const start = `https://${domain}`;
  try {
    const response = await get(start, 8_000, fetchImpl);
    const final = publicHost(response.url);
    if (!final) return;
    const text = (await response.text()).slice(0, 400_000);
    const image = metaImage(text, response.url);
    if (!image) return;
    const title = text.match(/<title[^>]*>([^<]{1,160})<\/title>/i)?.[1]?.trim();
    return { url: image, title, kind: "page", source: final, landing: start };
  } catch {
    return;
  }
}

function plain(value: string | undefined) {
  return value?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || undefined;
}

async function wikimedia(
  query: string,
  limit: number,
  fetchImpl: FetchLike = fetch,
): Promise<SearchImage[]> {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query);
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrlimit", String(limit));
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|extmetadata");
  url.searchParams.set("iiurlwidth", "1200");
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");
  try {
    const response = await get(url.toString(), 8_000, fetchImpl);
    const payload = (await response.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            title?: string;
            imageinfo?: Array<{
              thumburl?: string;
              url?: string;
              descriptionurl?: string;
              extmetadata?: Record<string, { value?: string }>;
            }>;
          }
        >;
      };
    };
    return Object.values(payload.query?.pages ?? {}).flatMap((page): SearchImage[] => {
      const info = page.imageinfo?.[0];
      const src = absolute(info?.thumburl ?? info?.url);
      if (!src || /\.svg(?:\?|$)/i.test(src)) return [];
      const meta = info?.extmetadata ?? {};
      return [
        {
          url: src,
          thumbnail: src,
          title: plain(page.title)?.replace(/^File:\s*/i, ""),
          creator: plain(meta.Artist?.value),
          license: plain(meta.LicenseShortName?.value),
          source: "Wikimedia Commons",
          landing: absolute(info?.descriptionurl),
          kind: "search",
        },
      ];
    });
  } catch {
    return [];
  }
}

async function openverse(
  query: string,
  limit: number,
  fetchImpl: FetchLike = fetch,
): Promise<SearchImage[]> {
  const url = new URL(OPENVERSE);
  url.searchParams.set("q", query);
  url.searchParams.set("page_size", String(limit));
  url.searchParams.set("mature", "false");
  try {
    const response = await get(url.toString(), 8_000, fetchImpl);
    const payload = (await response.json()) as {
      results?: Array<{
        url?: string;
        thumbnail?: string;
        title?: string;
        creator?: string;
        license?: string;
        source?: string;
        foreign_landing_url?: string;
      }>;
    };
    return (payload.results ?? []).flatMap((item): SearchImage[] => {
      const src = absolute(item.url);
      if (!src) return [];
      return [
        {
          url: src,
          thumbnail: absolute(item.thumbnail) ?? src,
          title: item.title,
          creator: item.creator,
          license: item.license,
          source: item.source,
          landing: absolute(item.foreign_landing_url),
          kind: "search",
        },
      ];
    });
  } catch {
    return [];
  }
}

/**
 * Find images without Playwright. Official logo/OG images cover company and
 * product pages; Openverse covers general visual topics. The model must only
 * use the URLs returned here, never guess an image address.
 */
export async function searchImages(input: {
  query: string;
  domain?: string;
  limit?: number;
  /** Internal seam for deterministic cache tests. */
  fetchImpl?: FetchLike;
}) {
  const query = input.query.trim();
  const limit = Math.max(1, Math.min(6, input.limit ?? 4));
  const domain = publicHost(input.domain) ?? domainFromQuery(query);
  const ttl = imageCacheTtl();
  const cacheKey = `${domain ?? ""}|${query.toLowerCase()}|${limit}`;
  if (ttl > 0) {
    const cached = imageCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.result, id: randomUUID() };
    }
    if (cached) imageCache.delete(cacheKey);
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const images: SearchImage[] = [];
  if (domain) {
    const [brand, hero] = await Promise.all([
      logo(domain, fetchImpl),
      pageImage(domain, fetchImpl),
    ]);
    if (brand) images.push(brand);
    if (hero) images.push(hero);
  }
  if (query.length > 1) {
    const [open, wiki] = await Promise.all([
      openverse(query, limit, fetchImpl),
      wikimedia(query, limit, fetchImpl),
    ]);
    images.push(...open, ...wiki);
  }
  const seen = new Set<string>();
  const unique = images.filter((image) => {
    if (seen.has(image.url)) return false;
    seen.add(image.url);
    return true;
  });
  const result: ImageSearchResult = {
    id: randomUUID(),
    query,
    domain,
    images: unique.slice(0, limit),
    note: unique.length
      ? "Use these exact URLs in markdown images; include the creator/license when present."
      : "No image URL was returned. Answer with text only; do not invent an image URL.",
  };
  if (ttl > 0) {
    if (imageCache.size >= 100) {
      const oldest = imageCache.keys().next().value;
      if (oldest !== undefined) imageCache.delete(oldest);
    }
    imageCache.set(cacheKey, {
      expiresAt: Date.now() + (result.images.length ? ttl : Math.min(ttl, 30_000)),
      result,
    });
  }
  return result;
}
