import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import {
  capturePdfDownload,
  MAX_DOWNLOAD_BYTES,
  type PdfDownload,
  readDownloadFailures,
} from "./downloads.ts";
import { WorkerError } from "./errors.ts";
import { validatePublicUrl } from "./network.ts";
import { startEgressProxy } from "./proxy.ts";
import { navigationTimeoutMs, networkIdleTimeoutMs } from "./timeouts.ts";

export interface Session {
  id: string;
  title: string;
  url: string;
  status: "active" | "closed" | "error";
  updatedAt: string;
}
type Running = {
  context: BrowserContext;
  page: Page;
  touched: number;
  pending: Set<Promise<void>>;
  downloadError?: boolean;
  profileDir: string;
  tempDirectory: string;
};
type Spare = {
  warmDir: string;
  instance: Running;
};
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateSessionId(id: unknown): string {
  if (typeof id !== "string" || !SESSION_ID.test(id))
    throw new WorkerError("INVALID_SESSION", "A valid UUID session ID is required.");
  return id.toLowerCase();
}

export async function createBrowserManager(options: {
  dataDir: string;
  maxSessions?: number;
  maxProfiles?: number;
  idleTimeoutMs?: number;
}) {
  const {
    dataDir,
    maxSessions = 3,
    maxProfiles = 100,
    idleTimeoutMs = 30 * 60_000,
  } = options;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const sessions = new Map<string, Session>();
  const running = new Map<string, Running>();
  const queues = new Map<string, Promise<unknown>>();
  const profileDirs = new Map<string, string>();
  const proxy = await startEgressProxy();
  for (const id of await readdir(dataDir)) {
    if (!SESSION_ID.test(id)) continue;
    try {
      const stored = JSON.parse(
        await readFile(join(dataDir, id, "session.json"), "utf8"),
      ) as Session;
      sessions.set(id, { ...stored, id, status: "closed" });
      const profileMarker = (await readFile(join(dataDir, id, "profile.txt"), "utf8")).trim();
      if (profileMarker) profileDirs.set(id, profileMarker);
    } catch {
      /* An incomplete first launch has no session metadata to restore. */
    }
    if (sessions.has(id)) await readDownloadFailures(join(dataDir, id), true);
  }
  try {
    const warmRoot = join(dataDir, ".warm");
    const referenced = new Set([...profileDirs.values()].map((path) => dirname(path)));
    for (const token of await readdir(warmRoot)) {
      const dir = join(warmRoot, token);
      if (!referenced.has(dir)) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    /* no leftover warm profiles */
  }
  const directory = (id: string) => join(dataDir, validateSessionId(id));
  const headless = process.env.WORKER_HEADLESS !== "false";
  const launch = async (profileDir: string, tempDirectory: string, useHeadless: boolean) => {
    const { chromium } = await import("playwright");
    return chromium.launchPersistentContext(profileDir, {
      // Chromium does not need the worker API credential in its environment.
      env: {
        HOME: process.env.HOME ?? "/tmp",
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LANG: "C.UTF-8",
        // Chromium does not need the worker API credential, but headful
        // mode does need the X display started by the entrypoint.
        ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
      },
      headless: useHeadless,
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      timezoneId: "Asia/Shanghai",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      serviceWorkers: "allow",
      acceptDownloads: true,
      downloadsPath: tempDirectory,
      timeout: 25_000,
      args: [
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-extensions",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ...(useHeadless ? [] : ["--window-size=1440,900"]),
      ],
    });
  };
  async function configureContext(context: BrowserContext) {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
      Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
    });
    await context.route("**/*", async (route) => {
      try {
        await validatePublicUrl(route.request().url());
        await route.continue();
      } catch {
        await route.abort("blockedbyclient").catch(() => {});
      }
    });
  }
  async function launchBrowser(profileDir: string, tempDirectory: string) {
    let context: BrowserContext;
    try {
      context = await launch(profileDir, tempDirectory, headless);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (headless || !/x\s*server|display|platform failed to initialize/i.test(message))
        throw cause;
      context = await launch(profileDir, tempDirectory, true);
    }
    return context;
  }
  async function persist(session: Session) {
    const path = join(directory(session.id), "session.json");
    await writeFile(`${path}.tmp`, JSON.stringify(session), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }
  async function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    queues.set(id, next);
    try {
      return await next;
    } finally {
      if (queues.get(id) === next) queues.delete(id);
    }
  }
  function active(id: string) {
    const value = running.get(id);
    if (!value || value.page.isClosed())
      throw new WorkerError(
        "SESSION_CLOSED",
        "Open this browser session before using its console.",
        409,
      );
    value.touched = Date.now();
    return value;
  }
  async function refresh(id: string) {
    const instance = active(id);
    if (instance.page.url() !== "about:blank") await validatePublicUrl(instance.page.url());
    const session: Session = {
      id,
      title: (await instance.page.title()).slice(0, 300),
      url: instance.page.url(),
      status: "active",
      updatedAt: new Date().toISOString(),
    };
    sessions.set(id, session);
    await persist(session);
    return session;
  }
  async function downloads(id: string): Promise<PdfDownload[]> {
    if (!sessions.has(id))
      throw new WorkerError("SESSION_NOT_FOUND", "Browser session not found.", 404);
    const folder = join(directory(id), "downloads");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const list: PdfDownload[] = [];
    for (const name of await readdir(folder)) {
      if (!name.endsWith(".json")) continue;
      const item = JSON.parse(await readFile(join(folder, name), "utf8")) as PdfDownload;
      list.push(item);
    }
    return list;
  }
  async function navigate(id: string, url: string) {
    const target = await validatePublicUrl(url);
    const { page } = active(id);
    try {
      await page.goto(target.url.href, {
        waitUntil: "domcontentloaded",
        timeout: navigationTimeoutMs,
      });
      // SPAs such as ChatGPT finish rendering after domcontentloaded. Do not make
      // every navigation wait for networkidle, but give the page a short,
      // configurable chance before returning control to the user or agent.
      if (networkIdleTimeoutMs > 0) {
        await page
          .waitForLoadState("networkidle", { timeout: networkIdleTimeoutMs })
          .catch(() => {});
      }
      // Chromium can follow redirects outside Playwright's initial route hook.
      // The proxy blocks those sockets, but its 403 is still an HTTP response:
      // validate the final location so the API does not report it as success.
      await validatePublicUrl(page.url());
    } catch (error) {
      if (error instanceof WorkerError && error.code === "BLOCKED_URL") {
        await page.goto("about:blank", { timeout: 5000 }).catch(() => {});
        throw error;
      }
      // A successful attachment intentionally aborts page navigation.
      if (error instanceof Error && /Download is starting/.test(error.message)) return refresh(id);
      // A slow SPA or a bot-check page may have a usable URL/title even when
      // domcontentloaded does not fire within the timeout. Return what we have
      // instead of turning every slow site into a hard tool failure.
      const current = page.url();
      if (current && current !== "about:blank") return refresh(id);
      const host = target.url.host;
      throw new WorkerError(
        "NAVIGATION_FAILED",
        `${host} could not be opened. It may block automated browsers, require a sign-in, or be unreachable. Open it on your phone if the site shows a verification screen.`,
        502,
      );
    }
    return refresh(id);
  }
  async function closeSession(id: string) {
    const instance = running.get(id);
    const stored = sessions.get(id);
    if (!stored) throw new WorkerError("SESSION_NOT_FOUND", "Browser session not found.", 404);
    if (instance) {
      await instance.context.storageState({ path: join(directory(id), "storage.json") });
      await instance.context.close();
      await Promise.allSettled(instance.pending);
      running.delete(id);
    }
    const result: Session = { ...stored, status: "closed", updatedAt: new Date().toISOString() };
    sessions.set(id, result);
    await persist(result);
    return result;
  }

  async function removeSessionArtifacts(id: string) {
    const profileDir = profileDirs.get(id) ?? join(directory(id), "profile");
    running.delete(id);
    sessions.delete(id);
    profileDirs.delete(id);
    await rm(directory(id), { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    if (profileDir.startsWith(join(dataDir, ".warm"))) {
      await rm(dirname(profileDir), { recursive: true, force: true }).catch(() => {});
    }
    await rm(join("/tmp", `hypercode-downloads-${id}`), { recursive: true, force: true }).catch(
      () => {},
    );
  }

  async function removeSession(id: string) {
    const instance = running.get(id);
    if (instance) {
      await instance.context.close().catch(() => {});
      await Promise.allSettled(instance.pending);
      running.delete(id);
      await rm(instance.tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
    await removeSessionArtifacts(id);
    return { id, deleted: true };
  }

  /** Drop the least-recently-used saved profile so new accounts can always open one. */
  async function evictSavedProfile() {
    const candidates = [...sessions.values()]
      .filter((session) => !running.has(session.id) && !queues.has(session.id))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    for (const candidate of candidates) {
      try {
        await removeSessionArtifacts(candidate.id);
        console.log(`[worker] evicted oldest saved profile ${candidate.id}`);
        return true;
      } catch {
        /* try the next candidate */
      }
    }
    return false;
  }

  let spare: Spare | undefined;
  let sparePromise: Promise<void> | undefined;
  let warmPoolEnabled = false;

  function attachPageEvents(id: string, instance: Running) {
    const { page, tempDirectory } = instance;
    page.on("dialog", (dialog) => {
      void dialog.dismiss();
    });
    page.on("download", (download) => {
      const pending = downloads(id).then((saved) =>
        capturePdfDownload({
          directory: directory(id),
          tempDirectory,
          download,
          limitReached: saved.length + instance.pending.size > 20,
        }),
      );
      instance.pending.add(pending);
      void pending.then(
        () => instance.pending.delete(pending),
        () => {
          instance.downloadError = true;
          instance.pending.delete(pending);
        },
      );
    });
  }

  async function ensureSpare() {
    if (!warmPoolEnabled || spare) return sparePromise;
    if (sparePromise) return sparePromise;
    sparePromise = (async () => {
      const token = randomUUID();
      const warmDir = join(dataDir, ".warm", token);
      const profileDir = join(warmDir, "profile");
      const tempDirectory = join("/tmp", `hypercode-warm-${token}`);
      try {
        await mkdir(profileDir, { recursive: true, mode: 0o700 });
        await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
        const context = await launchBrowser(profileDir, tempDirectory);
        try {
          await configureContext(context);
          const page = context.pages()[0] ?? (await context.newPage());
          page.setDefaultTimeout(navigationTimeoutMs);
          await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
          spare = {
            warmDir,
            instance: {
              context,
              page,
              touched: Date.now(),
              pending: new Set(),
              profileDir,
              tempDirectory,
            },
          };
          console.log("[worker] chromium spare ready");
        } catch (error) {
          await context.close().catch(() => {});
          throw error;
        }
      } catch (error) {
        await rm(warmDir, { recursive: true, force: true }).catch(() => {});
        await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
        console.warn(
          "[worker] chromium warmup skipped",
          error instanceof Error ? error.name : "unknown",
        );
      } finally {
        sparePromise = undefined;
      }
    })();
    return sparePromise;
  }

  async function createSession(id: string, url: string) {
    await validatePublicUrl(url);
    if (running.has(id)) return navigate(id, url);
    if (running.size >= maxSessions) {
      // Free a browser slot from the least-recently-used active session instead
      // of failing a new account while old tabs sit idle.
      const victim = [...running.entries()]
        .filter(([candidateId]) => candidateId !== id)
        .sort((a, b) => a[1].touched - b[1].touched)[0]?.[0];
      if (victim) {
        await serial(victim, () => closeSession(victim)).catch(() => {});
        if (!running.has(victim)) console.log(`[worker] closed idle session ${victim} for a new one`);
      }
    }
    if (running.size >= maxSessions)
      throw new WorkerError(
        "SESSION_LIMIT",
        `Close an active session before opening another (limit ${maxSessions}).`,
        409,
      );
    if (!sessions.has(id)) {
      while (sessions.size >= maxProfiles) {
        if (!(await evictSavedProfile())) break;
      }
      if (sessions.size >= maxProfiles)
        throw new WorkerError(
          "PROFILE_LIMIT",
          `The worker has reached its ${maxProfiles} saved-profile limit.`,
          409,
        );
    }
    const previous = sessions.get(id);
    if (!previous && !profileDirs.has(id) && spare) {
      const instance = spare.instance;
      spare = undefined;
      instance.touched = Date.now();
      running.set(id, instance);
      profileDirs.set(id, instance.profileDir);
      await mkdir(directory(id), { recursive: true, mode: 0o700 });
      await writeFile(join(directory(id), "profile.txt"), instance.profileDir, { mode: 0o600 });
      attachPageEvents(id, instance);
      const initial: Session = {
        id,
        title: "New session",
        url,
        status: "active",
        updatedAt: new Date().toISOString(),
      };
      sessions.set(id, initial);
      await persist(initial);
      try {
        const result = await navigate(id, url);
        void ensureSpare();
        return result;
      } catch (error) {
        await instance.context.close().catch(() => {});
        await Promise.allSettled(instance.pending);
        running.delete(id);
        await removeSessionArtifacts(id);
        await rm(instance.tempDirectory, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }
    const profileDir = profileDirs.get(id) ?? join(directory(id), "profile");
    const tempDirectory = join("/tmp", `hypercode-downloads-${id}`);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
    let context: BrowserContext;
    try {
      context = await launchBrowser(profileDir, tempDirectory);
    } catch (cause) {
      if (!previous) await removeSessionArtifacts(id);
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
      // The bare sentence made "Chromium was never installed" and "out of memory" look
      // identical, and pointed at a server that was set up fine.
      throw new WorkerError(
        "BROWSER_UNAVAILABLE",
        `Chromium could not start: ${cause instanceof Error ? cause.message : String(cause)}. Rebuild the browser-worker image and check its resource limits.`,
        503,
      );
    }
    try {
      const statePath = join(directory(id), "storage.json");
      try {
        const state = JSON.parse(await readFile(statePath, "utf8")) as Awaited<
          ReturnType<BrowserContext["storageState"]>
        >;
        await context.addCookies(state.cookies);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      await configureContext(context);
      for (const old of context.pages()) await old.close();
      const page = await context.newPage();
      page.setDefaultTimeout(navigationTimeoutMs);
      await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
      const instance: Running = {
        context,
        page,
        touched: Date.now(),
        pending: new Set(),
        profileDir,
        tempDirectory,
      };
      running.set(id, instance);
      attachPageEvents(id, instance);
      const initial: Session = {
        id,
        title: previous?.title ?? "New session",
        url,
        status: "active",
        updatedAt: new Date().toISOString(),
      };
      sessions.set(id, initial);
      await persist(initial);
      const result = await navigate(id, url);
      void ensureSpare();
      return result;
    } catch (error) {
      await context.close().catch(() => {});
      await Promise.allSettled(running.get(id)?.pending ?? []);
      running.delete(id);
      if (previous) {
        const failed: Session = {
          ...previous,
          url,
          status: "error",
          updatedAt: new Date().toISOString(),
        };
        sessions.set(id, failed);
        await persist(failed);
      } else {
        await removeSessionArtifacts(id);
      }
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  const sweeper = setInterval(() => {
    for (const [id, instance] of running)
      if (Date.now() - instance.touched > idleTimeoutMs) {
        void serial(id, () => closeSession(id)).catch(() => {});
      }
  }, 60_000);
  sweeper.unref();
  return {
    /** Launch and close a throwaway Chromium so the first real session is not a cold start. */
    warmup: async () => {
      warmPoolEnabled = true;
      await ensureSpare();
    },
    list: () => [...sessions.values()],
    create: (id: string, url: string) =>
      serial("create", () => serial(id, () => createSession(id, url))),
    navigate: (id: string, url: string) => serial(id, () => navigate(id, url)),
    closeSession: (id: string) => serial(id, () => closeSession(id)),
    remove: (id: string) => serial(id, () => removeSession(id)),
    screenshot: (id: string) =>
      serial(id, () => active(id).page.screenshot({ type: "png", timeout: 10_000 })),
    /**
     * Live Chromium screencast for the phone console. Frames are JPEG base64
     * pushed as they are painted, so a static screenshot poll is no longer needed.
     */
    stream: async (id: string, onFrame: (frame: string) => void, signal?: AbortSignal) => {
      const { page } = active(id);
      const client = await page.context().newCDPSession(page);
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        await client.send("Page.stopScreencast").catch(() => {});
        await client.detach().catch(() => {});
      };
      client.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
        if (stopped) return;
        // Watching live keeps the session alive; the idle sweeper otherwise
        // closes a page nobody is sending input to after 30 minutes.
        const current = running.get(id);
        if (current) current.touched = Date.now();
        onFrame(frame.data);
        void client.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
      });
      if (signal?.aborted) {
        await stop();
        return stop;
      }
      signal?.addEventListener("abort", () => void stop(), { once: true });
      await client.send("Page.startScreencast", {
        format: "jpeg",
        quality: 55,
        maxWidth: 1280,
        maxHeight: 800,
        everyNthFrame: 1,
      });
      return stop;
    },
    read: (id: string) =>
      serial(id, async () => {
        const { page } = active(id);
        await validatePublicUrl(page.url());
        // Evaluation is fixed by the worker; callers cannot inject JavaScript.
        const result = await page.evaluate(() => {
          const text = document.body?.innerText ?? "";
          const hasPasswordField = Array.from(
            document.querySelectorAll('input[type="password"]'),
          ).some((element) => {
            const input = element as HTMLInputElement;
            const rect = input.getBoundingClientRect();
            const style = getComputedStyle(input);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.display !== "none" &&
              style.visibility !== "hidden"
            );
          });
          const loginPath =
            /(?:^|\/)(?:login|log-in|signin|sign-in|sign_in|auth|sso|account\/login)(?:\/|$)/i.test(
              location.pathname,
            ) ||
            /^(?:login|signin|sign-in|auth|accounts?)\./i.test(location.hostname);
          return {
            url: location.href,
            title: document.title.slice(0, 300),
            text: text.slice(0, 100_000),
            truncated: text.length > 100_000,
            loginRequired: hasPasswordField || loginPath,
          };
        });
        await validatePublicUrl(result.url);
        const session: Session = {
          id,
          url: result.url,
          title: result.title,
          status: "active",
          updatedAt: new Date().toISOString(),
        };
        sessions.set(id, session);
        await persist(session);
        return result;
      }),
    input: (id: string, input: Record<string, unknown>) =>
      serial(id, async () => {
        const { page } = active(id);
        const { type, x, y, key, text, deltaY } = input;
        if (
          type === "click" &&
          typeof x === "number" &&
          typeof y === "number" &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          x >= 0 &&
          x < 1280 &&
          y >= 0 &&
          y < 800
        )
          await page.mouse.click(x, y);
        else if (type === "text" && typeof text === "string" && text.length <= 10_000)
          await page.keyboard.insertText(text);
        else if (
          type === "key" &&
          typeof key === "string" &&
          /^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Control\+a|Meta\+a|Shift\+Tab)$/.test(
            key,
          )
        )
          await page.keyboard.press(key);
        else if (
          type === "scroll" &&
          typeof deltaY === "number" &&
          Number.isFinite(deltaY) &&
          Math.abs(deltaY) <= 5000
        )
          await page.mouse.wheel(0, deltaY);
        else throw new WorkerError("INVALID_INPUT", "Unsupported browser input or coordinates.");
        return refresh(id);
      }),
    downloads: async (id: string) => {
      const saved = await downloads(id);
      if (running.get(id)?.downloadError)
        throw new WorkerError(
          "DOWNLOAD_STORE_FAILED",
          "A download outcome could not be saved. Check worker storage and try again.",
          500,
        );
      return { downloads: saved, failures: await readDownloadFailures(directory(id)) };
    },
    download: async (id: string, downloadId: string) => {
      validateSessionId(downloadId);
      const metadata = (await downloads(id)).find((item) => item.id === downloadId);
      if (!metadata) throw new WorkerError("DOWNLOAD_NOT_FOUND", "PDF download not found.", 404);
      const path = join(directory(id), "downloads", `${downloadId}.pdf`);
      const info = await stat(path);
      if (info.size > MAX_DOWNLOAD_BYTES)
        throw new WorkerError("DOWNLOAD_TOO_LARGE", "The PDF exceeds 10 MiB.", 413);
      return { metadata, bytes: await readFile(path) };
    },
    close: async () => {
      clearInterval(sweeper);
      if (sparePromise) await sparePromise.catch(() => {});
      await Promise.allSettled([...queues.values()]);
      await Promise.allSettled([...running.keys()].map(closeSession));
      if (spare) {
        const pendingSpare = spare;
        spare = undefined;
        await pendingSpare.instance.context.close().catch(() => {});
        await Promise.allSettled(pendingSpare.instance.pending);
        await rm(pendingSpare.warmDir, { recursive: true, force: true }).catch(() => {});
        await rm(pendingSpare.instance.tempDirectory, { recursive: true, force: true }).catch(
          () => {},
        );
      }
      await proxy.close();
    },
  };
}
