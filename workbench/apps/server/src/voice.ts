import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Hono } from "hono";
import { z } from "zod";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import { hexVoiceRoutes, hexVoiceStatus } from "./hex-voice.ts";
import { RealtimeVoiceStream } from "./voice-stream.ts";

const execFileAsync = promisify(execFile);
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

type VoiceResult = {
  text: string;
  provider: "hex" | "qwen3-asr";
  language?: string;
  seconds?: number;
};

type AudioInput = {
  bytes: Uint8Array;
  mime: string;
  name?: string;
  language?: string;
};

class ProviderUnavailable extends Error {}

function dashscopeKey() {
  return process.env.DASHSCOPE_API_KEY?.trim() || "";
}

function dashscopeUrl() {
  const base = (process.env.DASHSCOPE_BASE_URL || "https://dashscope.aliyuncs.com")
    .trim()
    .replace(/\/+$/, "");
  return `${base}/api/v1/services/aigc/multimodal-generation/generation`;
}

function hexCliPath(): string | undefined {
  const home = homedir();
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const roaming = process.env.APPDATA || join(home, "AppData", "Roaming");
    candidates.push(join(roaming, "hex", "bin", "hex.com"));
    candidates.push(join(roaming, "hex", "bin", "hex.exe"));
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Hex", "hex.com"));
      candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Hex", "hex.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Hex.app/Contents/MacOS/hex",
      join(home, "Applications", "Hex.app", "Contents", "MacOS", "hex"),
      "/opt/homebrew/bin/hex",
      "/usr/local/bin/hex",
    );
  } else {
    const dataHome = process.env.XDG_DATA_HOME?.startsWith("/")
      ? process.env.XDG_DATA_HOME
      : join(home, ".local", "share");
    candidates.push(
      join(home, ".local", "bin", "hex"),
      join(dataHome, "hex", "bin", "hex"),
      "/usr/local/bin/hex",
      "/usr/bin/hex",
    );
  }
  const separator = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH || "").split(separator)) {
    if (!dir) continue;
    candidates.push(join(dir, process.platform === "win32" ? "hex.com" : "hex"));
  }
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

function normalizeLanguage(value: string | undefined) {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "auto") return undefined;
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(normalized)) {
    throw new AppError("Unsupported voice language.", 400);
  }
  return normalized.split("-")[0];
}

function extensionFor(input: AudioInput) {
  const named = input.name?.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  if (named && ["wav", "mp3", "m4a", "mp4", "webm", "ogg", "oga", "opus", "flac", "aiff", "caf"].includes(named)) {
    return named;
  }
  const mime = input.mime.toLowerCase();
  if (mime.includes("webm")) return "webm";
  if (mime.includes("ogg") || mime.includes("opus")) return "ogg";
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return "m4a";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("flac")) return "flac";
  if (mime.includes("aiff")) return "aiff";
  if (mime.includes("caf")) return "caf";
  return "wav";
}

function audioMime(input: AudioInput) {
  const mime = input.mime.toLowerCase();
  if (mime.startsWith("audio/") && mime.length > 6) return mime;
  const ext = extensionFor(input);
  if (ext === "webm") return "audio/webm";
  if (ext === "ogg" || ext === "opus") return "audio/ogg";
  if (ext === "m4a" || ext === "mp4") return "audio/mp4";
  if (ext === "mp3") return "audio/mpeg";
  if (ext === "flac") return "audio/flac";
  if (ext === "aiff") return "audio/aiff";
  if (ext === "caf") return "audio/x-caf";
  return "audio/wav";
}

function parseJson(text: string) {
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return undefined;
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function transcribeWithHex(input: AudioInput): Promise<VoiceResult> {
  const cli = hexCliPath();
  if (!cli) throw new ProviderUnavailable("Hex is not installed");
  const file = join(tmpdir(), `hc-voice-${randomUUID()}.${extensionFor(input)}`);
  await writeFile(file, input.bytes, { mode: 0o600 });
  try {
    const args = ["transcribe", "--json"];
    if (input.language) args.push("--language", input.language);
    args.push(file);
    const { stdout } = await execFileAsync(cli, args, {
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    const payload = parseJson(stdout);
    const text = typeof payload?.text === "string" ? payload.text.trim() : "";
    if (typeof payload?.text !== "string") {
      throw new ProviderUnavailable("Unexpected Hex transcription response");
    }
    return { text, provider: "hex", ...(input.language ? { language: input.language } : {}) };
  } catch (error) {
    const child = error as { code?: number | string; stdout?: string; stderr?: string };
    if (Number(child.code) === 4) {
      const payload = parseJson(child.stdout || "");
      if (payload?.status === "transcript" && typeof payload.text === "string") {
        return { text: payload.text.trim(), provider: "hex" };
      }
      return { text: "", provider: "hex" };
    }
    throw new ProviderUnavailable(
      typeof child.code === "number" && child.code >= 0
        ? `Hex transcription exited with code ${child.code}`
        : "Hex transcription is unavailable",
    );
  } finally {
    await unlink(file).catch(() => {});
  }
}

async function transcribeWithDashscope(input: AudioInput): Promise<VoiceResult> {
  const key = dashscopeKey();
  if (!key) throw new ProviderUnavailable("DashScope is not configured");
  const model = process.env.DASHSCOPE_ASR_MODEL?.trim() || "qwen3-asr-flash";
  const asrOptions: Record<string, unknown> = { enable_itn: true };
  if (input.language) asrOptions.language = input.language;
  const dataUrl = `data:${audioMime(input)};base64,${Buffer.from(input.bytes).toString("base64")}`;
  const response = await fetch(dashscopeUrl(), {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      input: { messages: [{ role: "user", content: [{ audio: dataUrl }] }] },
      parameters: { asr_options: asrOptions },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const raw = await response.text();
  const payload = parseJson(raw) as
    | {
        output?: { choices?: { message?: { content?: { text?: unknown }[] | string } }[] };
        usage?: { seconds?: number };
        code?: string;
        message?: string;
        request_id?: string;
      }
    | undefined;
  if (!response.ok) {
    const code = typeof payload?.code === "string" ? payload.code : `http-${response.status}`;
    console.warn(`[Voice] DashScope transcription failed: ${code} (HTTP ${response.status})`);
    throw new ProviderUnavailable(`DashScope transcription failed (${code})`);
  }
  const content = payload?.output?.choices?.[0]?.message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .join("")
        : "";
  const seconds = typeof payload?.usage?.seconds === "number" ? payload.usage.seconds : undefined;
  return {
    text: text.trim(),
    provider: "qwen3-asr",
    ...(input.language ? { language: input.language } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
  };
}

const rateBuckets = new Map<string, number[]>();

function checkRate(owner: string) {
  const now = Date.now();
  const recent = (rateBuckets.get(owner) ?? []).filter((time) => now - time < 5 * 60_000);
  if (recent.length >= 60) {
    throw new AppError("Too many voice requests. Wait a few minutes and try again.", 429);
  }
  recent.push(now);
  rateBuckets.set(owner, recent);
  if (rateBuckets.size > 5_000) {
    for (const [key, times] of rateBuckets) {
      if (!times.some((time) => now - time < 5 * 60_000)) rateBuckets.delete(key);
    }
  }
}

const transcribeBody = z.object({
  audio: z.object({
    data: z.string().min(1),
    mime: z.string().optional(),
  }),
  language: z.string().optional(),
  provider: z.enum(["auto", "hex", "qwen3-asr"]).optional(),
});

function decodeBase64Audio(data: string) {
  const dataUrl = data.match(/^data:([^;,]+)?;base64,(.*)$/s);
  const mime = dataUrl?.[1] || "audio/wav";
  const encoded = (dataUrl?.[2] ?? data).replace(/\s+/g, "");
  return { bytes: new Uint8Array(Buffer.from(encoded, "base64")), mime };
}

export function voiceRoutes(
  store: Store,
  options: { quotaOwner?: (owner: string) => string } = {},
) {
  const app = new Hono<{ Variables: { owner: string } }>();
  app.route("/hex", hexVoiceRoutes());
  const realtime = new RealtimeVoiceStream({
    apiKey: dashscopeKey(),
    baseUrl: process.env.DASHSCOPE_BASE_URL,
    realtimeUrl: process.env.DASHSCOPE_REALTIME_URL,
  });

  async function streamQuota(owner: string) {
    const billingOwner = options.quotaOwner ? options.quotaOwner(owner) : owner;
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    return { billingOwner, quota: await store.voiceQuotaStatus(billingOwner, monthStart) };
  }

  function quotaExceeded(quota: Awaited<ReturnType<Store["voiceQuotaStatus"]>>) {
    return {
      error: `Monthly voice limit reached (${Math.round(quota.usedSeconds)}/${quota.limitSeconds} seconds). Upgrade your plan or wait until next month.`,
      code: "VOICE_QUOTA_EXCEEDED",
      plan: quota.plan,
      usedSeconds: quota.usedSeconds,
      limitSeconds: quota.limitSeconds,
      upgradeUrl: process.env.UPGRADE_URL ?? "",
    };
  }

  app.get("/", async (c) => {
    const hex = await hexVoiceStatus();
    const providers = [
      ...(hexCliPath() ? ["hex"] : []),
      ...(dashscopeKey() ? ["qwen3-asr"] : []),
    ];
    return c.json({
      hex,
      transcribe: {
        available: providers.length > 0,
        providers,
      },
      stream: {
        available: realtime.available,
        provider: "qwen3-asr-realtime",
        sampleRate: 16_000,
      },
    });
  });

  app.post("/stream/start", async (c) => {
    const owner = c.get("owner");
    checkRate(owner);
    if (!realtime.available) {
      throw new AppError("Voice streaming is not configured on this server.", 503);
    }
    const body = z
      .object({ language: z.string().optional() })
      .parse(await c.req.json().catch(() => ({})));
    const language = normalizeLanguage(body.language);
    const { billingOwner, quota } = await streamQuota(owner);
    if (quota.exceeded) return c.json(quotaExceeded(quota), 402);
    const started = await realtime.start(owner, { billingOwner, language });
    return c.json({
      ...started,
      provider: "qwen3-asr-realtime",
      remainingSeconds: Math.max(0, quota.limitSeconds - quota.usedSeconds),
    });
  });

  app.get("/stream/:id/events", async (c) => {
    return realtime.subscribe(c.get("owner"), c.req.param("id"), c.req.raw.signal);
  });

  app.post("/stream/:id/audio", async (c) => {
    const raw = await c.req.arrayBuffer();
    if (raw.byteLength > 256 * 1024) throw new AppError("Audio chunk is too large.", 413);
    realtime.append(c.get("owner"), c.req.param("id"), new Uint8Array(raw));
    return c.json({ ok: true });
  });

  app.post("/stream/:id/finish", async (c) => {
    const owner = c.get("owner");
    const { billingOwner, quota } = await streamQuota(owner);
    const result = await realtime.finish(owner, c.req.param("id"));
    const seconds = result.seconds;
    try {
      await store.recordVoiceCall({
        owner: result.billingOwner || billingOwner,
        provider: "qwen3-asr-realtime",
        seconds,
      });
    } catch (error) {
      console.warn("[Voice] usage metering failed", error instanceof Error ? error.name : "unknown");
    }
    return c.json({
      text: result.text,
      provider: "qwen3-asr",
      seconds,
      remainingSeconds: Math.max(0, quota.limitSeconds - quota.usedSeconds - seconds),
    });
  });

  app.post("/stream/:id/cancel", async (c) => {
    realtime.cancel(c.get("owner"), c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/transcribe", async (c) => {
    const owner = c.get("owner");
    checkRate(owner);
    const billingOwner = options.quotaOwner ? options.quotaOwner(owner) : owner;
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const voiceQuota = await store.voiceQuotaStatus(billingOwner, monthStart);
    if (voiceQuota.exceeded) {
      return c.json(
        {
          error: `Monthly voice limit reached (${Math.round(voiceQuota.usedSeconds)}/${voiceQuota.limitSeconds} seconds). Upgrade your plan or wait until next month.`,
          code: "VOICE_QUOTA_EXCEEDED",
          plan: voiceQuota.plan,
          usedSeconds: voiceQuota.usedSeconds,
          limitSeconds: voiceQuota.limitSeconds,
          upgradeUrl: process.env.UPGRADE_URL ?? "",
        },
        402,
      );
    }
    const contentType = c.req.header("content-type") || "";
    let input: AudioInput & { provider?: "auto" | "hex" | "qwen3-asr" };
    if (contentType.includes("multipart/form-data")) {
      const body = await c.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) throw new AppError("Audio file is required.", 400);
      if (file.size === 0) throw new AppError("No audio was received.", 400);
      if (file.size > MAX_AUDIO_BYTES) {
        throw new AppError("Voice recording is too large; keep dictations under 10 MB.", 413);
      }
      const requested = typeof body.provider === "string" ? body.provider : "";
      input = {
        bytes: new Uint8Array(await file.arrayBuffer()),
        mime: file.type || "audio/webm",
        name: file.name || undefined,
        language: normalizeLanguage(
          typeof body.language === "string" ? body.language : undefined,
        ),
        ...(requested === "hex" || requested === "qwen3-asr" || requested === "auto"
          ? { provider: requested }
          : {}),
      };
    } else {
      const body = transcribeBody.parse(await c.req.json());
      const decoded = decodeBase64Audio(body.audio.data);
      if (decoded.bytes.length === 0) throw new AppError("No audio was received.", 400);
      if (decoded.bytes.length > MAX_AUDIO_BYTES) {
        throw new AppError("Voice recording is too large; keep dictations under 10 MB.", 413);
      }
      input = {
        bytes: decoded.bytes,
        mime: body.audio.mime || decoded.mime,
        language: normalizeLanguage(body.language),
        provider: body.provider,
      };
    }

    const preference = input.provider ?? "auto";
    const candidates: (() => Promise<VoiceResult>)[] = [];
    if (preference === "hex") {
      candidates.push(() => transcribeWithHex(input));
    } else if (preference === "qwen3-asr") {
      candidates.push(() => transcribeWithDashscope(input));
    } else {
      if (hexCliPath()) candidates.push(() => transcribeWithHex(input));
      if (dashscopeKey()) candidates.push(() => transcribeWithDashscope(input));
    }
    if (candidates.length === 0) {
      throw new AppError("Voice transcription is not configured on this server.", 503);
    }
    for (const candidate of candidates) {
      try {
        const result = await candidate();
        const seconds = typeof result.seconds === "number" && Number.isFinite(result.seconds) ? result.seconds : 0;
        try {
          await store.recordVoiceCall({ owner: billingOwner, provider: result.provider, seconds });
        } catch (error) {
          console.warn("[Voice] usage metering failed", error instanceof Error ? error.name : "unknown");
        }
        return c.json({ ...result, remainingSeconds: Math.max(0, voiceQuota.limitSeconds - voiceQuota.usedSeconds - seconds) });
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (!(error instanceof ProviderUnavailable)) {
          console.warn("[Voice] transcription provider failed", error instanceof Error ? error.name : "unknown");
        }
      }
    }
    throw new AppError("Voice transcription is temporarily unavailable. Please try again.", 502);
  });

  return app;
}
