import { randomUUID } from "node:crypto";
import { AppError } from "./errors.ts";

const SAMPLE_RATE = 16_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const MAX_SESSION_BYTES = BYTES_PER_SECOND * 120;
const IDLE_MS = 90_000;
const START_TIMEOUT_MS = 10_000;
const FINISH_TIMEOUT_MS = 20_000;

type RealtimeEvent = {
  data?: unknown;
  error?: { message?: string };
};

export interface RealtimeSocket {
  addEventListener(type: string, listener: (event: RealtimeEvent) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type StreamEvent = {
  text?: string;
  final?: boolean;
  error?: string;
};

type Subscriber = {
  push(event: StreamEvent): void;
};

type FinishWaiter = {
  resolve(text: string): void;
  reject(error: Error): void;
};

type StreamSession = {
  id: string;
  owner: string;
  billingOwner: string;
  socket: RealtimeSocket;
  createdAt: number;
  lastActivity: number;
  committed: string[];
  preview: string;
  subscribers: Set<Subscriber>;
  audioBytes: number;
  finished: boolean;
  closed: boolean;
  error?: string;
  waiter?: FinishWaiter;
};

export interface RealtimeVoiceStreamOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  realtimeUrl?: string;
  createSocket?: (url: string, headers: Record<string, string>) => RealtimeSocket;
  now?: () => number;
}

function defaultSocketFactory(url: string, headers: Record<string, string>) {
  const Socket = (
    globalThis as unknown as {
      WebSocket?: new (
        url: string,
        options: { headers: Record<string, string> },
      ) => RealtimeSocket;
    }
  ).WebSocket;
  if (!Socket) throw new Error("WebSocket is unavailable");
  return new Socket(url, { headers });
}

function realtimeUrl(model: string, explicit: string | undefined, baseUrl: string | undefined) {
  if (explicit?.trim()) return explicit.trim();
  const base = (baseUrl || process.env.DASHSCOPE_BASE_URL || "https://dashscope.aliyuncs.com")
    .trim()
    .replace(/\/+$/, "");
  const ws = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${ws}/api-ws/v1/realtime?model=${encodeURIComponent(model)}`;
}

function parseSocketData(data: unknown): Record<string, unknown> | undefined {
  let text: string;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString("utf8");
  else if (ArrayBuffer.isView(data)) {
    text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  } else return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Bridges browser PCM16 audio to DashScope's Qwen-ASR-Realtime WebSocket.
 * Audio arrives over HTTP chunks, partial transcripts stream back over SSE, and
 * finish() returns the combined transcript once DashScope signals completion.
 */
export class RealtimeVoiceStream {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly url: string;
  private readonly socketFactory: (url: string, headers: Record<string, string>) => RealtimeSocket;
  private readonly now: () => number;
  private readonly sessions = new Map<string, StreamSession>();
  private readonly sweeper: ReturnType<typeof setInterval>;
  readonly available: boolean;

  constructor(options: RealtimeVoiceStreamOptions) {
    this.apiKey = options.apiKey.trim();
    this.model = options.model?.trim() || "qwen3-asr-flash-realtime";
    this.url = realtimeUrl(this.model, options.realtimeUrl, options.baseUrl);
    this.now = options.now ?? Date.now;
    this.socketFactory =
      options.createSocket ??
      (() => {
        if (typeof (globalThis as { WebSocket?: unknown }).WebSocket !== "function")
          throw new Error("WebSocket is unavailable");
        return defaultSocketFactory;
      })();
    this.available = Boolean(this.apiKey) && (Boolean(options.createSocket) || typeof (globalThis as { WebSocket?: unknown }).WebSocket === "function");
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  async start(
    owner: string,
    options: { billingOwner?: string; language?: string } = {},
  ): Promise<{ id: string; sampleRate: number }> {
    if (!this.available) throw new AppError("Voice streaming is not configured on this server.", 503);
    this.sweep();
    const id = randomUUID();
    let socket: RealtimeSocket;
    try {
      socket = this.socketFactory(this.url, { Authorization: `Bearer ${this.apiKey}` });
    } catch {
      throw new AppError("Voice streaming is temporarily unavailable.", 502);
    }
    const session: StreamSession = {
      id,
      owner,
      billingOwner: options.billingOwner ?? owner,
      socket,
      createdAt: this.now(),
      lastActivity: this.now(),
      committed: [],
      preview: "",
      subscribers: new Set(),
      audioBytes: 0,
      finished: false,
      closed: false,
    };
    this.sessions.set(id, session);
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new AppError("Voice streaming took too long to start.", 504));
        }, START_TIMEOUT_MS);
        const settle = (error?: AppError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        socket.addEventListener("open", () => {
          const transcription: Record<string, unknown> = {};
          if (options.language) transcription.language = options.language;
          this.send(session, {
            type: "session.update",
            session: {
              modalities: ["text"],
              input_audio_format: "pcm",
              sample_rate: SAMPLE_RATE,
              input_audio_transcription: transcription,
              turn_detection: {
                type: "server_vad",
                threshold: 0.0,
                silence_duration_ms: 400,
              },
            },
          });
        });
        socket.addEventListener("message", (event) => {
          const data = parseSocketData(event.data);
          if (!data) return;
          this.handleEvent(session, data);
          if (!settled && data.type === "session.updated") settle();
          else if (!settled && data.type === "error") {
            settle(new AppError("Voice streaming is temporarily unavailable. Please try again.", 502));
          }
        });
        socket.addEventListener("error", () => {
          if (!settled) settle(new AppError("Voice streaming is temporarily unavailable.", 502));
        });
        socket.addEventListener("close", () => {
          if (session.closed) return;
          session.closed = true;
          if (!session.finished) {
            this.sessions.delete(id);
            this.rejectWaiter(session, new AppError("Voice streaming ended unexpectedly.", 502));
            this.broadcast(session, {
              error: "Voice streaming ended unexpectedly. Tap the microphone to try again.",
              final: true,
            });
          }
          if (!settled) settle(new AppError("Voice streaming ended before it started.", 502));
        });
      });
      return { id, sampleRate: SAMPLE_RATE };
    } catch (error) {
      this.release(session);
      throw error;
    }
  }

  append(owner: string, id: string, audio: Uint8Array) {
    const session = this.owned(owner, id);
    session.lastActivity = this.now();
    if (session.closed || session.finished)
      throw new AppError("Voice stream is no longer active.", 409);
    if (session.error) throw new AppError(session.error, 502);
    if (!audio.byteLength) return;
    if (session.audioBytes + audio.byteLength > MAX_SESSION_BYTES) {
      session.error = "Voice recording is too long. Keep dictations under 2 minutes.";
      this.broadcast(session, { error: session.error, final: true });
      this.rejectWaiter(session, new AppError(session.error, 413));
      throw new AppError(session.error, 413);
    }
    session.audioBytes += audio.byteLength;
    try {
      this.send(session, {
        type: "input_audio_buffer.append",
        audio: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString("base64"),
      });
    } catch {
      throw new AppError("Voice stream send failed. Please try again.", 502);
    }
  }

  subscribe(owner: string, id: string, signal?: AbortSignal) {
    const session = this.owned(owner, id);
    session.lastActivity = this.now();
    const encoder = new TextEncoder();
    let ended = false;
    let subscriber: Subscriber | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (ended) return;
      ended = true;
      if (subscriber) session.subscribers.delete(subscriber);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const close = () => {
          cleanup();
          try {
            controller.close();
          } catch {
            /* stream already closed */
          }
        };
        const write = (event: StreamEvent) => {
          if (ended) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            cleanup();
            return;
          }
          if (event.final || event.error) close();
        };
        subscriber = { push: write };
        session.subscribers.add(subscriber);
        const initial = this.composite(session);
        if (initial) write({ text: initial });
        if (session.error) write({ error: session.error, final: true });
        if (signal?.aborted) {
          close();
          return;
        }
        onAbort = () => close();
        signal?.addEventListener("abort", onAbort, { once: true });
      },
      cancel: () => cleanup(),
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  async finish(owner: string, id: string) {
    const session = this.owned(owner, id);
    session.lastActivity = this.now();
    try {
      if (!session.finished) {
        if (session.error) throw new AppError(session.error, 502);
        await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.rejectWaiter(
              session,
              new AppError("Voice transcription timed out. Please try again.", 504),
            );
          }, FINISH_TIMEOUT_MS);
          session.waiter = {
            resolve: (text) => {
              clearTimeout(timer);
              resolve(text);
            },
            reject: (error) => {
              clearTimeout(timer);
              reject(error);
            },
          };
          try {
            this.send(session, { type: "session.finish" });
          } catch {
            clearTimeout(timer);
            reject(new AppError("Voice stream send failed. Please try again.", 502));
          }
        });
      }
      const text = this.finalText(session);
      return {
        text,
        seconds: Math.round((session.audioBytes / BYTES_PER_SECOND) * 100) / 100,
        billingOwner: session.billingOwner,
      };
    } finally {
      this.release(session);
    }
  }

  cancel(owner: string, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) return;
    this.release(session);
  }

  private owned(owner: string, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) throw new AppError("Voice stream not found.", 404);
    return session;
  }

  private send(session: StreamSession, payload: Record<string, unknown>) {
    if (session.closed) return;
    session.socket.send(
      JSON.stringify({ event_id: `event_${randomUUID().slice(0, 12)}`, ...payload }),
    );
  }

  private handleEvent(session: StreamSession, data: Record<string, unknown>) {
    const type = typeof data.type === "string" ? data.type : "";
    if (
      type === "conversation.item.input_audio_transcription.text" ||
      type === "conversation.item.input_audio_transcription.delta"
    ) {
      const confirmed = typeof data.text === "string" ? data.text : "";
      const tentative = typeof data.stash === "string" ? data.stash : "";
      const preview = `${confirmed}${tentative}`.trim();
      if (preview) {
        session.preview = preview;
        this.broadcast(session, { text: this.composite(session) });
      }
      return;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const transcript = typeof data.transcript === "string" ? data.transcript.trim() : "";
      if (transcript && session.committed.at(-1) !== transcript) session.committed.push(transcript);
      session.preview = "";
      this.broadcast(session, { text: this.composite(session) });
      return;
    }
    if (type === "session.finished") {
      session.finished = true;
      const text = this.finalText(session);
      this.broadcast(session, { text, final: true });
      this.resolveWaiter(session, text);
      return;
    }
    if (type === "error") {
      const rawError = data.error;
      const code =
        rawError && typeof rawError === "object" && "code" in rawError && typeof rawError.code === "string"
          ? rawError.code
          : "unknown";
      console.warn(`[Voice] realtime stream error (${code})`);
      session.error = "Voice streaming failed. Tap the microphone to try again.";
      this.broadcast(session, { error: session.error, final: true });
      this.rejectWaiter(session, new AppError(session.error, 502));
    }
  }

  private composite(session: StreamSession) {
    const parts = [...session.committed];
    if (session.preview) parts.push(session.preview);
    return parts.join(" ").trim();
  }

  private finalText(session: StreamSession) {
    return this.composite(session);
  }

  private broadcast(session: StreamSession, event: StreamEvent) {
    for (const subscriber of [...session.subscribers]) {
      try {
        subscriber.push(event);
      } catch {
        session.subscribers.delete(subscriber);
      }
    }
  }

  private resolveWaiter(session: StreamSession, text: string) {
    const waiter = session.waiter;
    session.waiter = undefined;
    waiter?.resolve(text);
  }

  private rejectWaiter(session: StreamSession, error: Error) {
    const waiter = session.waiter;
    session.waiter = undefined;
    waiter?.reject(error);
  }

  private release(session: StreamSession) {
    if (session.closed) {
      this.sessions.delete(session.id);
      return;
    }
    session.closed = true;
    this.sessions.delete(session.id);
    this.rejectWaiter(session, new AppError("Voice stream cancelled.", 409));
    this.broadcast(session, { text: this.finalText(session), final: true });
    session.subscribers.clear();
    try {
      session.socket.close();
    } catch {
      /* socket already closed */
    }
  }

  private sweep() {
    const now = this.now();
    for (const session of this.sessions.values()) {
      if (now - session.lastActivity <= IDLE_MS) continue;
      session.error = "Voice recording timed out.";
      this.broadcast(session, { error: session.error, final: true });
      this.rejectWaiter(session, new AppError(session.error, 408));
      this.release(session);
    }
  }
}
