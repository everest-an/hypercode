export interface Trust3CatalogModel {
  id: string;
  groupId: number | null;
  modality: string;
}

interface CatalogCache {
  at: number;
  models: Trust3CatalogModel[];
}

let cache: CatalogCache | null = null;

function catalogUrl() {
  return (
    process.env.TRUST3_CATALOG_URL?.trim() ||
    "https://api.trust3.pro/api/v1/model-plaza/catalog"
  );
}

function catalogTtlMs() {
  const configured = Number(process.env.TRUST3_CATALOG_TTL_MS ?? 30_000);
  return Number.isFinite(configured) && configured >= 5_000 ? configured : 30_000;
}

function parseCatalog(payload: unknown): Trust3CatalogModel[] {
  const data = (payload as { data?: { models?: unknown } } | null)?.data;
  const raw = data?.models;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const models: Trust3CatalogModel[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    const id = typeof item.model === "string" && item.model.trim() ? item.model.trim() : key.trim();
    if (!id) continue;
    const groupId = Number(item.group_id);
    const modality = typeof item.modality === "string" ? item.modality.trim().toLowerCase() : "text";
    models.push({
      id,
      groupId: Number.isInteger(groupId) && groupId > 0 ? groupId : null,
      modality: modality || "text",
    });
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

/** Live Trust3 public model catalog with a short in-memory cache. Failures keep the last good data. */
export async function fetchTrust3CatalogModels(now = Date.now()): Promise<Trust3CatalogModel[]> {
  if (cache && now - cache.at < catalogTtlMs()) return cache.models;
  try {
    const response = await fetch(catalogUrl(), {
      headers: { "User-Agent": "HyperCode-Cloud" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
    const models = parseCatalog(await response.json());
    if (!models.length) throw new Error("catalog returned no models");
    cache = { at: now, models };
    return models;
  } catch {
    if (!cache) cache = { at: now, models: [] };
    return cache.models;
  }
}

export async function trust3ModelChoices(): Promise<string[]> {
  const models = await fetchTrust3CatalogModels();
  // Video models are invoked through the generate_video tool, not chat completions.
  return models.filter((model) => model.modality !== "video").map((model) => `trust3/${model.id}`);
}

export async function trust3ModelGroupId(model: string, now = Date.now()): Promise<number | null> {
  const normalized = model.trim().replace(/^trust3\//, "");
  if (!normalized) return null;
  const models = await fetchTrust3CatalogModels(now);
  return models.find((item) => item.id === normalized)?.groupId ?? null;
}

export function resetTrust3CatalogCacheForTests() {
  cache = null;
}
