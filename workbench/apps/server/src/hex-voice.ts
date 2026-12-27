import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "./errors.ts";

type Registration = { port: number; token: string; apiVersion?: number; pid?: number };
type Active = { owner: string; id: number; ownerToken: string };

function registrationPath() {
  const home = homedir();
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "hex", "local-api.json");
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "hex", "local-api.json");
  }
  const data = process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.startsWith("/")
    ? process.env.XDG_DATA_HOME
    : join(home, ".local", "share");
  return join(data, "hex", "local-api.json");
}

export async function hexVoiceStatus() {
  const reg = await registration();
  if (!reg) return { available: false, reason: "Hex is not installed or not running" };
  try {
    const [health, capabilities] = await Promise.all([
      hexRequest(reg, "/health", {}, 2_000),
      hexRequest(reg, "/capabilities", {}, 2_000),
    ]);
    if (!health.ok || !capabilities.ok) {
      return { available: false, reason: "Hex local API is not responding" };
    }
    const [h, cap] = [await parseJson(health), await parseJson(capabilities)];
    return {
      available: true,
      version: typeof h.version === "string" ? h.version : undefined,
      apiVersion: typeof h.apiVersion === "number" ? h.apiVersion : undefined,
      capabilities: cap,
    };
  } catch {
    return { available: false, reason: "Hex local API is not reachable" };
  }
}

async function registration(): Promise<Registration | undefined> {
  try {
    const raw = JSON.parse(await readFile(registrationPath(), "utf8")) as Partial<Registration>;
    if (!Number.isInteger(raw.port) || !raw.port || raw.port < 1 || raw.port > 65535) return undefined;
    if (typeof raw.token !== "string" || !raw.token) return undefined;
    return { port: raw.port, token: raw.token, apiVersion: raw.apiVersion, pid: raw.pid };
  } catch {
    return undefined;
  }
}

async function hexRequest(
  reg: Registration,
  path: string,
  init: RequestInit = {},
  timeoutMs = 20_000,
) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${reg.token}`);
  if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return fetch(`http://127.0.0.1:${reg.port}${path}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  });
}

async function parseJson(response: Response) {
  const text = await response.text();
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return { text };
  }
}

/**
 * Local Hex dictation bridge. Reads the owner-only local-api.json written by
 * the Hex desktop app and exposes a same-origin, owner-authenticated proxy so
 * the Workbench web/mobile client can use Hex without ever receiving its token.
 */
export function hexVoiceRoutes() {
  const app = new Hono<{ Variables: { owner: string } }>();
  const active = new Map<string, Active>();
  const key = (owner: string, id: number | string) => `${owner}:${id}`;

  app.get("/", async (c) => c.json(await hexVoiceStatus()));

  app.post("/start", async (c) => {
    const reg = await registration();
    if (!reg) throw new AppError("Hex is not installed or not running", 503);
    const response = await hexRequest(reg, "/dictations", {
      method: "POST",
      body: JSON.stringify({ source: "hypercode", partials: true }),
    });
    const payload = await parseJson(response);
    if (!response.ok || typeof payload.id !== "number" || typeof payload.ownerToken !== "string") {
      throw new AppError(
        typeof payload.message === "string" ? payload.message : "Hex could not start dictation",
        502,
      );
    }
    const owner = c.get("owner");
    active.set(key(owner, payload.id), { owner, id: payload.id, ownerToken: payload.ownerToken });
    return c.json({
      id: payload.id,
      sampleRate: typeof payload.sampleRate === "number" ? payload.sampleRate : undefined,
    });
  });

  app.post("/:id/heartbeat", async (c) => {
    const owner = c.get("owner");
    const id = Number(c.req.param("id"));
    const current = active.get(key(owner, id));
    if (!current) throw new AppError("Hex dictation not found", 404);
    const reg = await registration();
    if (!reg) throw new AppError("Hex is not running", 503);
    const response = await hexRequest(reg, `/dictations/${id}/heartbeat`, {
      method: "POST",
      headers: { "x-hex-dictation-token": current.ownerToken },
      body: "{}",
    });
    if (!response.ok) throw new AppError("Hex heartbeat failed", 502);
    return c.json({ ok: true });
  });

  app.get("/:id/partials", async (c) => {
    const owner = c.get("owner");
    const id = Number(c.req.param("id"));
    const current = active.get(key(owner, id));
    if (!current) throw new AppError("Hex dictation not found", 404);
    const reg = await registration();
    if (!reg) throw new AppError("Hex is not running", 503);
    const response = await hexRequest(reg, `/dictations/${id}/partials`, {
      headers: { "x-hex-dictation-token": current.ownerToken, Accept: "text/event-stream" },
      signal: c.req.raw.signal,
    });
    if (!response.ok || !response.body) throw new AppError("Hex partials unavailable", 502);
    return new Response(response.body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  app.post("/:id/finish", async (c) => {
    const owner = c.get("owner");
    const id = Number(c.req.param("id"));
    const current = active.get(key(owner, id));
    if (!current) throw new AppError("Hex dictation not found", 404);
    const reg = await registration();
    if (!reg) throw new AppError("Hex is not running", 503);
    try {
      const response = await hexRequest(
        reg,
        `/dictations/${id}/finish`,
        {
          method: "POST",
          headers: { "x-hex-dictation-token": current.ownerToken },
          body: "{}",
        },
        180_000,
      );
      const payload = await parseJson(response);
      active.delete(key(owner, id));
      if (!response.ok) {
        throw new AppError(
          typeof payload.message === "string" ? payload.message : "Hex transcription failed",
          502,
        );
      }
      const transcript =
        typeof payload.transcript === "string"
          ? payload.transcript
          : typeof payload.text === "string"
            ? payload.text
            : "";
      return c.json({ text: transcript });
    } catch (error) {
      active.delete(key(owner, id));
      throw error;
    }
  });

  app.post("/:id/cancel", async (c) => {
    const owner = c.get("owner");
    const id = Number(c.req.param("id"));
    const current = active.get(key(owner, id));
    if (!current) return c.json({ ok: true });
    active.delete(key(owner, id));
    const reg = await registration();
    if (reg) {
      await hexRequest(reg, `/dictations/${id}/cancel`, {
        method: "POST",
        headers: { "x-hex-dictation-token": current.ownerToken },
        body: "{}",
      }).catch(() => undefined);
    }
    return c.json({ ok: true });
  });

  return app;
}
