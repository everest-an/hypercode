import { z } from "zod";

const metaValue = z.union([z.string().max(120), z.number().finite(), z.boolean()]);
const rumEventSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[a-zA-Z0-9_.:-]+$/),
  ms: z.number().finite().min(0).max(600_000).optional(),
  view: z.string().trim().max(64).optional(),
  route: z.string().trim().max(200).optional(),
  meta: z.record(z.string().max(40), metaValue).optional(),
});

/** Logs compact, non-identifying client latency events. Rate limited per IP. */
export function createRumLogger() {
  const buckets = new Map<string, { start: number; count: number }>();
  const limit = 240;
  const windowMs = 60_000;
  return (ip: string, payload: unknown) => {
    const now = Date.now();
    const bucket = buckets.get(ip);
    if (!bucket || now - bucket.start > windowMs) {
      buckets.set(ip, { start: now, count: 1 });
    } else if (bucket.count >= limit) {
      return;
    } else {
      bucket.count += 1;
    }
    if (buckets.size > 5000) {
      for (const [key, value] of buckets) {
        if (now - value.start > windowMs) buckets.delete(key);
      }
    }
    const rawEvents = Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object" && Array.isArray((payload as { events?: unknown }).events)
        ? (payload as { events: unknown[] }).events
        : payload && typeof payload === "object"
          ? [payload]
          : [];
    for (const raw of rawEvents.slice(0, 20)) {
      const parsed = rumEventSchema.safeParse(raw);
      if (!parsed.success) continue;
      const event = parsed.data;
      const parts = [`name=${event.name}`];
      if (event.ms !== undefined) parts.push(`ms=${Math.round(event.ms)}`);
      if (event.view) parts.push(`view=${event.view}`);
      if (event.route) parts.push(`route=${event.route}`);
      if (event.meta) parts.push(`meta=${JSON.stringify(event.meta).slice(0, 300)}`);
      console.log(`[rum] ${parts.join(" ")}`);
    }
  };
}
