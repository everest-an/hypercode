import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BrowserSession } from "../../../packages/domain/src/index.ts";
import type { Auth } from "./auth.ts";
import { browserConsole } from "./browser-console.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";
import { readPublicPage, type ReadablePage } from "./web-read.ts";

const sessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  status: z.enum(["idle", "active", "closed", "error"]),
  updatedAt: z.string(),
});
const readSchema = z.object({
  url: z.string(),
  title: z.string().max(300),
  text: z.string().max(100_000),
  truncated: z.boolean(),
  loginRequired: z.boolean().optional(),
});
const failureSchema = z.object({
  id: z.string(),
  name: z.string(),
  code: z.string(),
  message: z.string(),
  createdAt: z.string(),
});
type ChatBrowser = { id: string; sessionId: string };

// A browser request covers a Playwright action and its response. Long pages,
// uploads and downloads need more than the old 60 seconds, but a malformed
// value must not turn into an invalid AbortSignal timeout.
const requestTimeoutMs = Math.max(
  5_000,
  Number(process.env.BROWSER_REQUEST_TIMEOUT_MS ?? 180_000) || 180_000,
);

export function browseTextLimit() {
  return Math.max(1000, Number(process.env.BROWSE_TEXT_MAX_CHARS ?? 16_000) || 16_000);
}

export type ObservedPage = {
  sessionId?: string;
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  mode?: "http";
  loginRequired?: boolean;
};

function shapeObserved(page: ObservedPage, limit: number): ObservedPage {
  return {
    ...page,
    text: page.text.slice(0, limit),
    truncated: page.truncated || page.text.length > limit,
    ...(page.loginRequired ? { loginRequired: true } : {}),
  };
}

function sameSite(a: string, b: string) {
  try {
    const first = new URL(a).hostname.replace(/^www\./, "").toLowerCase();
    const second = new URL(b).hostname.replace(/^www\./, "").toLowerCase();
    return (
      first === second || first.endsWith(`.${second}`) || second.endsWith(`.${first}`)
    );
  } catch {
    return false;
  }
}

export class BrowserService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private health?: { checkedAt: number; reachable: Promise<boolean> };
  private readonly webReader: (url: string, signal?: AbortSignal) => Promise<ReadablePage>;
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly auth: Auth,
    private readonly files: Files,
    private readonly now: () => number = Date.now,
    options: { webReader?: (url: string, signal?: AbortSignal) => Promise<ReadablePage> } = {},
  ) {
    this.webReader = options.webReader ?? readPublicPage;
  }
  private async readOverHttp(url: string, signal?: AbortSignal): Promise<ObservedPage | undefined> {
    if (this.config.browseHttpFirst === false) return undefined;
    try {
      signal?.throwIfAborted();
      const page = await this.webReader(url, signal);
      signal?.throwIfAborted();
      return page;
    } catch (error) {
      signal?.throwIfAborted();
      return undefined;
    }
  }
  /** Whether the configured worker answers its health check, cached briefly for snapshots. */
  reachable(): Promise<boolean> {
    if (!this.config.workerUrl || !this.config.workerToken) return Promise.resolve(false);
    const now = this.now();
    if (this.health && now - this.health.checkedAt < 15_000) return this.health.reachable;
    const reachable = fetch(`${this.config.workerUrl}/health`, {
      signal: AbortSignal.timeout(2000),
    }).then(
      (response) => response.ok,
      () => false,
    );
    this.health = { checkedAt: now, reachable };
    return reachable;
  }
  private async serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.queues.set(id, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(id) === next) this.queues.delete(id);
    }
  }
  private async request(path: string, body?: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.config.workerUrl || !this.config.workerToken)
      throw new AppError("Browser worker is not configured. Start it using the setup guide.", 503);
    let response: Response;
    try {
      response = await fetch(`${this.config.workerUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${this.config.workerToken}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)])
          : AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      signal?.throwIfAborted();
      throw new AppError(
        "Browser worker is unavailable. Check that its container is running.",
        503,
      );
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new AppError(
        typeof payload?.error?.message === "string"
          ? payload.error.message
          : "Browser request failed",
        502,
      );
    }
    return response;
  }
  async get(owner: string, id: string) {
    const value = await this.db.get<BrowserSession>(owner, "browsers", id);
    if (!value) throw new AppError("Browser session not found", 404);
    return value;
  }
  decorate(owner: string, session: BrowserSession) {
    return {
      ...session,
      consoleUrl: this.auth.sign(owner, `/api/browsers/${session.id}/console`),
      previewUrl: this.auth.sign(owner, `/api/browsers/${session.id}/preview`),
    };
  }
  private async save(owner: string, payload: unknown, expectedId: string) {
    const session = sessionSchema.parse(payload);
    if (session.id !== expectedId)
      throw new AppError("Browser worker returned a different session", 502);
    await this.db.put(owner, "browsers", session);
    return this.decorate(owner, session);
  }
  async create(owner: string, url: string) {
    const id = randomUUID();
    // Record ownership before calling the worker, including when its response is lost.
    await this.db.put(owner, "browsers", {
      id,
      url,
      title: "New browser session",
      status: "idle",
      updatedAt: new Date().toISOString(),
    });
    return this.reopen(owner, id, url);
  }
  private async openOwned(owner: string, id: string, url?: string, signal?: AbortSignal) {
    const value = await this.get(owner, id);
    const target = url ?? value.url;
    try {
      const response = await this.request("/sessions", { id, url: target }, signal);
      return await this.save(owner, await response.json(), id);
    } catch (error) {
      await this.save(
        owner,
        { ...value, url: target, status: "error", updatedAt: new Date().toISOString() },
        id,
      );
      throw error;
    }
  }
  reopen(owner: string, id: string, url?: string) {
    return this.serial(id, () => this.openOwned(owner, id, url));
  }
  navigate(owner: string, id: string, url: string) {
    return this.reopen(owner, id, url);
  }
  private async readOwned(owner: string, id: string, signal?: AbortSignal) {
    const session = await this.get(owner, id);
    const result = readSchema.parse(
      await (await this.request(`/sessions/${id}/read`, undefined, signal)).json(),
    );
    await this.save(
      owner,
      {
        ...session,
        url: result.url,
        title: result.title,
        status: "active",
        updatedAt: new Date().toISOString(),
      },
      id,
    );
    return result;
  }
  read(owner: string, id: string) {
    return this.serial(id, () => this.readOwned(owner, id));
  }
  async observe(owner: string, url: string, existingId?: string): Promise<ObservedPage> {
    const limit = browseTextLimit();
    const quick = await this.readOverHttp(url);
    if (quick && !quick.loginRequired) return shapeObserved(quick, limit);
    const id = existingId ?? (await this.create(owner, url)).id;
    return this.serial(id, async () => {
      if (existingId) await this.openOwned(owner, id, url);
      const page = await this.readOwned(owner, id);
      return {
        sessionId: id,
        ...page,
        ...(page.loginRequired || quick?.loginRequired ? { loginRequired: true } : {}),
      };
    });
  }
  async observeForThread(
    owner: string,
    threadId: string,
    url: string,
    signal?: AbortSignal,
  ): Promise<ObservedPage> {
    signal?.throwIfAborted();
    const limit = browseTextLimit();
    const existing = await this.db.get<ChatBrowser>(owner, "chat-browsers", threadId);
    let quick: ObservedPage | undefined;
    if (existing) {
      const session = await this.db.get<BrowserSession>(owner, "browsers", existing.sessionId);
      // Once a thread has signed into a site, keep using that browser profile for
      // the same site so authenticated pages are readable instead of the login wall.
      if (!session || !sameSite(session.url, url)) {
        quick = await this.readOverHttp(url, signal);
        if (quick && !quick.loginRequired) return shapeObserved(quick, limit);
      }
    } else {
      quick = await this.readOverHttp(url, signal);
      if (quick && !quick.loginRequired) return shapeObserved(quick, limit);
    }
    // Persist the association before contacting the worker so failed/lost responses
    // and later chat turns keep using the same profile instead of exhausting its limit.
    const association =
      existing ??
      (await this.db.insertIfAbsent(owner, "chat-browsers", {
        id: threadId,
        sessionId: randomUUID(),
      })) ??
      (await this.db.get<ChatBrowser>(owner, "chat-browsers", threadId));
    if (!association) throw new AppError("Could not reserve the chat browser session", 500);
    const id = association.sessionId;
    await this.db.insertIfAbsent(owner, "browsers", {
      id,
      url,
      title: "New browser session",
      status: "idle",
      updatedAt: new Date().toISOString(),
    });
    return this.serial(id, async () => {
      signal?.throwIfAborted();
      await this.openOwned(owner, id, url, signal);
      signal?.throwIfAborted();
      const page = await this.readOwned(owner, id, signal);
      signal?.throwIfAborted();
      return {
        sessionId: id,
        url: page.url,
        title: page.title,
        text: page.text.slice(0, limit),
        truncated: page.truncated || page.text.length > limit,
        ...(page.loginRequired || quick?.loginRequired ? { loginRequired: true } : {}),
      };
    });
  }
  async close(owner: string, id: string) {
    return this.serial(id, async () => {
      await this.get(owner, id);
      return this.save(owner, await (await this.request(`/sessions/${id}/close`, {})).json(), id);
    });
  }
  async preview(owner: string, id: string) {
    await this.get(owner, id);
    return this.request(`/sessions/${id}/screenshot`);
  }
  /** Opens the worker's live Chromium screencast and returns its SSE response. */
  async stream(owner: string, id: string, signal?: AbortSignal) {
    await this.get(owner, id);
    if (!this.config.workerUrl || !this.config.workerToken)
      throw new AppError("Browser worker is not configured. Start it using the setup guide.", 503);
    let response: Response;
    try {
      response = await fetch(`${this.config.workerUrl}/sessions/${id}/stream`, {
        headers: {
          Authorization: `Bearer ${this.config.workerToken}`,
          Accept: "text/event-stream",
        },
        signal,
      });
    } catch {
      signal?.throwIfAborted();
      throw new AppError("Browser worker is unavailable. Check that its container is running.", 503);
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new AppError(
        typeof payload?.error?.message === "string"
          ? payload.error.message
          : "Browser stream failed",
        502,
      );
    }
    return response;
  }
  async input(owner: string, id: string, value: unknown) {
    return this.serial(id, async () => {
      await this.get(owner, id);
      return this.save(
        owner,
        await (await this.request(`/sessions/${id}/input`, value)).json(),
        id,
      );
    });
  }
  async imports(owner: string, id: string) {
    await this.get(owner, id);
    const { downloads, failures } = z
      .object({
        downloads: z.array(
          z.object({ id: z.string(), name: z.string(), size: z.number(), mimeType: z.string() }),
        ),
        failures: z.array(failureSchema),
      })
      .parse(await (await this.request(`/sessions/${id}/downloads`)).json());
    const saved = [];
    for (const download of downloads) {
      const existing = await this.db.get<{ fileId: string }>(
        owner,
        "browser-downloads",
        download.id,
      );
      if (existing) {
        saved.push(this.files.signed(owner, await this.files.get(owner, existing.fileId)));
        continue;
      }
      const response = await this.request(
        `/sessions/${id}/downloads/${encodeURIComponent(download.id)}`,
      );
      const file = await this.files.importUpload(
        owner,
        download.name,
        download.mimeType,
        new Uint8Array(await response.arrayBuffer()),
        `Browser · ${id}`,
      );
      await this.db.put(owner, "browser-downloads", { id: download.id, fileId: file.id });
      saved.push(file);
    }
    return { files: saved, failures };
  }
  /** Delete every saved browser profile owned by a workspace (account deletion). */
  async purgeOwner(owner: string) {
    const sessions = await this.db.list<BrowserSession>(owner, "browsers");
    const associations = await this.db.list<ChatBrowser>(owner, "chat-browsers");
    const ids = new Set<string>(sessions.map((session) => session.id));
    for (const association of associations) ids.add(association.sessionId);
    await Promise.allSettled(
      [...ids].map((id) =>
        this.serial(id, async () => {
          try {
            await this.request(
              `/sessions/${id}/delete`,
              {},
              AbortSignal.timeout(10_000),
            );
          } catch {
            /* account erasure still proceeds; worker eviction removes leftovers */
          }
        }),
      ),
    );
  }
  console(owner: string, id: string, initialUrl?: string) {
    return browserConsole({
      previewUrl: this.auth.sign(owner, `/api/browsers/${id}/preview`),
      streamUrl: this.auth.sign(owner, `/api/browsers/${id}/stream`),
      navigateUrl: this.auth.sign(owner, `/api/browsers/${id}/navigate`),
      initialUrl,
    });
  }
}
