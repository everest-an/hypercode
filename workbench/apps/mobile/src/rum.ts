export type RumMeta = Record<string, string | number | boolean>;

const sent = { count: 0 };
const MAX_EVENTS = 160;

export function nowMs() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/** Best-effort, low-volume client latency reporting. Never throws or blocks the UI. */
export function reportRum(
  baseUrl: string | undefined,
  name: string,
  ms?: number,
  extra: { route?: string; view?: string; meta?: RumMeta } = {},
) {
  if (!baseUrl || sent.count >= MAX_EVENTS) return;
  sent.count += 1;
  const url = `${baseUrl.replace(/\/+$/, "")}/api/rum`;
  const payload = JSON.stringify({
    name,
    ...(ms !== undefined && Number.isFinite(ms) ? { ms: Math.max(0, Math.round(ms)) } : {}),
    ...(extra.route ? { route: extra.route.slice(0, 200) } : {}),
    ...(extra.view ? { view: extra.view.slice(0, 64) } : {}),
    ...(extra.meta ? { meta: extra.meta } : {}),
  });
  try {
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    if (nav && typeof nav.sendBeacon === "function") {
      const blob = new Blob([payload], { type: "text/plain;charset=UTF-8" });
      if (nav.sendBeacon(url, blob)) return;
    }
  } catch {
    /* fall through to fetch */
  }
  try {
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    /* telemetry must never break the app */
  }
}

/** Collapse dynamic ids/numbers so route labels stay low-cardinality. */
export function rumRoute(path: string) {
  return path
    .split("?")[0]
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "/:id")
    .replace(/\/\d+/g, "/:n")
    .slice(0, 200);
}
