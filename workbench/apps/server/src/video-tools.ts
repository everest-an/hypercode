import { defineTool } from "@copilotkit/runtime/v2";
import { z } from "zod";
import type { Store } from "./db.ts";
import type { Files } from "./files.ts";
import { ownerTrust3Keys } from "./engine/llm-proxy.ts";
import { fetchTrust3CatalogModels } from "./trust3-catalog.ts";

interface SeedanceTask {
  id?: string | null;
  status?: string | null;
  model?: string | null;
  content?: { video_url?: string | null } | null;
  error?: { code?: string | null; message?: string | null } | null;
  duration?: number | null;
  resolution?: string | null;
  ratio?: string | null;
  output_format?: string | null;
}

function trust3Origin() {
  const raw = (process.env.TRUST3_UPSTREAM_BASE_URL || "https://api.trust3.pro/v1").trim();
  try {
    return new URL(raw).origin;
  } catch {
    return "https://api.trust3.pro";
  }
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Video generation was cancelled."));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("Video generation was cancelled."));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function requestSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readJson(response: Response, label: string) {
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message =
      body && typeof body === "object"
        ? ((body as { error?: { message?: string } | string }).error as
            | { message?: string }
            | string
            | undefined)
        : undefined;
    const detail =
      typeof message === "string"
        ? message
        : message && typeof message === "object" && typeof message.message === "string"
          ? message.message
          : text.slice(0, 240);
    throw new Error(`${label} failed (HTTP ${response.status}${detail ? `: ${detail}` : ""})`);
  }
  return body;
}

function videoModelError(model: string, available: string[]) {
  return new Error(
    `Unknown video model "${model}". Available video models: ${available.join(", ") || "seeddance-2.6-flash"}.`,
  );
}

async function generateSeedanceVideo(options: {
  store: Store;
  files: Files;
  owner: string;
  prompt: string;
  model?: string;
  duration?: number;
  aspect?: string;
  resolution?: string;
  sound?: boolean;
  startImageUrl?: string;
  endImageUrl?: string;
  signal?: AbortSignal;
}) {
  const catalog = await fetchTrust3CatalogModels();
  const videoModels = catalog.filter((item) => item.modality === "video").map((item) => item.id);
  const model = (options.model?.trim() || process.env.VIDEO_DEFAULT_MODEL || "seeddance-2.6-flash").trim();
  if (videoModels.length > 0 && !videoModels.includes(model)) {
    throw videoModelError(model, videoModels);
  }
  if (videoModels.length === 0 && !/^seed(dance|ance)-/i.test(model)) {
    throw new Error(`Unknown video model "${model}". Use a Seedance video model such as seeddance-2.6-flash.`);
  }

  const keys = await ownerTrust3Keys(options.store, options.owner);
  const key =
    keys.find((entry) => entry.groupId === 15) ??
    keys.find((entry) => entry.groupId === null || entry.groupId === undefined);
  if (!key) {
    throw new Error(
      "Video generation requires an active Trust3 key in the video group (group 15). Add Trust3 balance and sign in again.",
    );
  }

  const origin = trust3Origin();
  const content: Record<string, unknown>[] = [{ type: "text", text: options.prompt }];
  if (options.startImageUrl) {
    content.push({
      type: "image_url",
      image_url: { url: options.startImageUrl },
      role: "first_frame",
    });
  }
  if (options.endImageUrl) {
    content.push({
      type: "image_url",
      image_url: { url: options.endImageUrl },
      role: "last_frame",
    });
  }
  const submitted = await readJson(
    await fetch(`${origin}/api/v3/contents/generations/tasks`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model,
        content,
        ...(options.duration !== undefined ? { duration: options.duration } : {}),
        ...(options.aspect ? { ratio: options.aspect } : {}),
        ...(options.resolution ? { resolution: options.resolution } : {}),
        ...(options.sound !== undefined ? { generate_audio: options.sound } : {}),
      }),
      signal: requestSignal(60_000, options.signal),
    }),
    "Seedance task submission",
  );
  const taskId =
    submitted && typeof submitted === "object"
      ? String((submitted as { id?: unknown }).id ?? "").trim()
      : "";
  if (!taskId) throw new Error("Seedance task submission returned no task ID.");

  const pollMs = Math.max(500, Number(process.env.VIDEO_GENERATION_POLL_MS ?? 5_000) || 5_000);
  const maxWaitMs = Math.max(
    30_000,
    Number(process.env.VIDEO_GENERATION_MAX_WAIT_MS ?? 10 * 60_000) || 10 * 60_000,
  );
  const deadline = Date.now() + maxWaitMs;
  let task: SeedanceTask | null = null;
  for (;;) {
    const current = (await readJson(
      await fetch(`${origin}/api/v3/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
        headers: { Authorization: `Bearer ${key.apiKey}`, Accept: "application/json" },
        signal: requestSignal(60_000, options.signal),
      }),
      "Seedance task status",
    )) as SeedanceTask;
    task = current;
    const status = String(current?.status ?? "").toLowerCase();
    if (status === "succeeded" || status === "success" || status === "completed") break;
    if (["failed", "cancelled", "canceled", "expired"].includes(status)) {
      const code = current?.error?.code ? ` (${current.error.code})` : "";
      const detail = current?.error?.message ? `: ${current.error.message}` : "";
      throw new Error(`Seedance video generation ${status}${code}${detail}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Seedance video is still generating (task ${taskId}) after ${Math.round(maxWaitMs / 1000)}s. Please try again later or use a faster model.`,
      );
    }
    await sleep(pollMs, options.signal);
  }

  const rawUrl = task?.content?.video_url;
  if (!rawUrl) throw new Error("Seedance completed without returning a video URL.");
  const videoUrl = /^https?:\/\//i.test(rawUrl)
    ? new URL(rawUrl)
    : new URL(rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`, `${origin}/`);
  const headers: Record<string, string> = {};
  if (videoUrl.origin === origin) headers.Authorization = `Bearer ${key.apiKey}`;
  const download = await fetch(videoUrl.toString(), {
    headers,
    signal: requestSignal(5 * 60_000, options.signal),
  });
  if (!download.ok) {
    throw new Error(`Could not download generated video (HTTP ${download.status}).`);
  }
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (!bytes.length) throw new Error("Generated video download was empty.");
  const outputFormat = String(task?.output_format ?? "").toLowerCase();
  const extension = outputFormat === "mov" || videoUrl.pathname.toLowerCase().endsWith(".mov") ? "mov" : "mp4";
  const mimeType =
    extension === "mov" ? "video/quicktime" : download.headers.get("content-type") || "video/mp4";
  const filename = `seedance-${model.replace(/[^a-z0-9._-]/gi, "-")}-${Date.now()}.${extension}`;
  const artifact = await options.files.importUpload(
    options.owner,
    filename,
    mimeType.startsWith("video/") ? mimeType : "video/mp4",
    bytes,
    `Seedance: ${model}`,
  );
  return {
    ok: true,
    model,
    taskId,
    file: {
      id: artifact.id,
      name: artifact.name,
      mimeType: artifact.mimeType,
      size: artifact.size,
      url: artifact.url,
    },
    durationSeconds: task?.duration ?? options.duration ?? null,
    resolution: task?.resolution ?? options.resolution ?? null,
    ratio: task?.ratio ?? options.aspect ?? null,
    message: "Video generated and saved to Files. The user can open or download it from Files.",
  };
}

export const videoInstructions =
  " When the user asks to make, create or generate a video (视频、短片、动画视频、MP4), automatically call generate_video to create it with Seedance using the user's Trust3 balance. The user does NOT need to mention Seedance or choose a video model. Do not substitute hand-written HTML/canvas unless the user explicitly asks for an HTML animation or web page. After generation, tell the user the video is saved in Files and ready to download or share.";

export function videoTools(
  store: Store,
  files: Files,
  owner: string,
  options: { signal?: AbortSignal } = {},
) {
  return [
    defineTool({
      name: "generate_video",
      description:
        "Generate a real MP4 video with Trust3's official Seedance video models (group 15) and save it to Files for download. Call this automatically whenever the user asks to make, create or generate a video, even if the user does not mention Seedance or pick a video model. It is slow and billed to the user's Trust3 balance. Common models: seeddance-2.6-flash (default), seeddance-2.6, seeddance-2.5-flash, seeddance-2.5, seeddance-2.0-fast, seeddance-2.0-mini. The result is saved as a downloadable video file in Files.",
      parameters: z.object({
        prompt: z.string().trim().min(1).max(4000),
        model: z.string().trim().max(100).optional(),
        duration: z.number().int().min(2).max(15).optional(),
        aspect: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"]).optional(),
        resolution: z.enum(["480p", "720p", "1080p"]).optional(),
        sound: z.boolean().optional(),
        startImageUrl: z.string().trim().max(4096).optional(),
        endImageUrl: z.string().trim().max(4096).optional(),
      }),
      execute: async (args) => {
        try {
          await options.signal?.throwIfAborted?.();
          return await generateSeedanceVideo({
            store,
            files,
            owner,
            prompt: args.prompt,
            model: args.model,
            duration: args.duration,
            aspect: args.aspect,
            resolution: args.resolution,
            sound: args.sound,
            startImageUrl: args.startImageUrl,
            endImageUrl: args.endImageUrl,
            signal: options.signal,
          });
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : "Video generation failed.",
          };
        }
      },
    }),
  ];
}

export { generateSeedanceVideo };
