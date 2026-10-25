import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import * as http from "node:http"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import type { Event } from "electron"
import { app, BrowserWindow } from "electron"

import { Deferred, Effect, Fiber } from "effect"
import contextMenu from "electron-context-menu"

import type { ServerReadyData } from "../preload/types"
import { checkAppExists, resolveAppPath } from "./apps"
import { resolveBundledPluginSource, seedBundledPlugin } from "./bundled-plugin"
import { ensureWorkModes } from "./work-modes"
import { installBundledSkills } from "./bundled-skills"
import { maintainDatabase } from "./maintenance"
import { cacheDir, configDir } from "./engine-paths"
import { CHANNEL, UPDATER_ENABLED } from "./constants"
import { SERVER_USERNAME } from "./server-credentials"
import { createSetupProgress } from "./setup-progress"
import { registerIpcHandlers, sendDeepLinks, sendMenuCommand } from "./ipc"
import { forwardInitializationFailure } from "./initialization"
import { exportDebugLogs, initCrashReporter, initLogging, startNetLog, write as writeLog } from "./logging"
import { createMenu } from "./menu"
import {
  finishFirstLaunchOnboarding,
  initializeOldLayoutEligibility,
  isFirstLaunchOnboardingPending,
  isOldLayoutEligible,
} from "./onboarding"
import {
  getDefaultServerUrl,
  preferAppEnv,
  setDefaultServerUrl,
  spawnLocalServer,
  type SidecarListener,
} from "./server"
import { setupAutoUpdater, showUpdaterDialog } from "./updater"
import { createPluginUpdaterController } from "./plugin-updater"
import { markPluginValidated, recoverPluginTransaction } from "./plugin-installer"
import { safeWebContentsURL } from "./window-state"
import {
  getLastFocusedWindow,
  registerRendererProtocol,
  setRelaunchHandler,
  setAppQuitting,
  setBackgroundColor,
  setDockIcon,
  restoreMainWindows,
} from "./windows"
import { createWslServersController } from "./wsl/servers"
import { registerWslIpcHandlers } from "./wsl/ipc"
import { spawnWslSidecar } from "./wsl/sidecar"
import { cleanupStoreFiles } from "./store-cleanup"
import { onStoreRecovery } from "./store"
import { startBackgroundCli } from "./background-cli"
import { setNativeTranslations } from "./native-translations"
import { getLicenseStatus } from "./license-state"

const APP_NAMES: Record<string, string> = {
  dev: "HyperCode Dev",
  beta: "HyperCode Beta",
  prod: "HyperCode",
}
const APP_IDS: Record<string, string> = {
  dev: "ai.awareliquid.hypercode.dev",
  beta: "ai.awareliquid.hypercode.beta",
  prod: "ai.awareliquid.hypercode",
}
const TEST_ONBOARDING = process.env.OPENCODE_TEST_ONBOARDING === "1"
const SIDECAR_VERSION = process.env.OPENCODE_SIDECAR_V2 === "1" ? "v2" : "v1"
const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"

let logger: ReturnType<typeof initLogging>
let server: SidecarListener | null = null

const pendingDeepLinks: string[] = []

// "hypercode" is the scheme we register with the OS; "opencode" is kept so
// links handed over by an older install still resolve. Must stay in sync with
// packages/app/src/pages/layout/deep-links.ts.
const DEEP_LINK_SCHEMES = ["hypercode://", "opencode://"]

export function collectDeepLinkArgs(argv: readonly string[]) {
  return argv.filter((arg) => DEEP_LINK_SCHEMES.some((scheme) => arg.startsWith(scheme)))
}

function useEnvProxy() {
  try {
    // Electron 41.2 runs Node 24.14.1; latest @types/node@24 is 24.12.2.
    ;(http as any).setGlobalProxyFromEnv()
  } catch (error) {
    logger.warn("failed to load proxy environment", error)
  }
}

function emitDeepLinks(urls: string[]) {
  if (urls.length === 0) return
  pendingDeepLinks.push(...urls)
  const win = getLastFocusedWindow()
  if (win) sendDeepLinks(win, urls)
}

async function killSidecar() {
  if (!server) return
  const current = server
  server = null
  await current.stop()
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))

    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }

    process.env[key] = items.join(",")
  }

  upsert("NO_PROXY")
  upsert("no_proxy")
}

const main = Effect.gen(function* () {
  contextMenu({ showSaveImageAs: true, showLookUpSelection: false, showSearchWithGoogle: false })

  // on macOS apps run in `/` which can cause issues with ripgrep
  try {
    process.chdir(homedir())
  } catch {}

  process.env.OPENCODE_DISABLE_EMBEDDED_WEB_UI = "true"

  const appId = app.isPackaged ? APP_IDS[CHANNEL] : "ai.awareliquid.hypercode.dev"
  const onboardingTestRoot = ((): string | undefined => {
    if (!TEST_ONBOARDING) return

    const root = join(tmpdir(), `hypercode-onboarding-${randomUUID()}`)
    rmSync(root, { recursive: true, force: true })
    ;["data", "config", "cache", "state", "desktop", "session"].forEach((dir) =>
      mkdirSync(join(root, dir), { recursive: true }),
    )
    process.env.OPENCODE_DB = ":memory:"
    process.env.XDG_DATA_HOME = join(root, "data")
    process.env.XDG_CONFIG_HOME = join(root, "config")
    process.env.XDG_CACHE_HOME = join(root, "cache")
    process.env.XDG_STATE_HOME = join(root, "state")
    return root
  })()
  app.setName(app.isPackaged ? APP_NAMES[CHANNEL] : "HyperCode Dev")
  app.setAppUserModelId(appId)
  app.setPath(
    "userData",
    onboardingTestRoot ? join(onboardingTestRoot, "desktop") : join(app.getPath("appData"), appId),
  )
  // Mac App Store (MAS) runs under App Sandbox, which redirects writes to os.homedir() into the app's
  // container. The engine resolves its config/cache through xdg-basedir, which falls back to os.homedir()
  // when XDG_* is unset — so under MAS the desktop and the engine can end up on *different* paths and the
  // desktop-staged config/cache is silently never read. Point XDG_* at the sandboxed userData/cache dirs
  // (already inside the container via app.getPath) so both sides agree. Unchanged for dmg/CI builds.
  if (process.mas) {
    const dataHome = app.getPath("userData")
    // No getPath("cache") in Electron; put the cache under userData so it stays inside the sandbox container.
    const cacheHome = join(dataHome, "cache")
    if (!onboardingTestRoot) {
      process.env.XDG_DATA_HOME = join(dataHome, "data")
      process.env.XDG_CONFIG_HOME = join(dataHome, "config")
      process.env.XDG_CACHE_HOME = cacheHome
      process.env.XDG_STATE_HOME = join(dataHome, "state")
    }
  }
  if (onboardingTestRoot) app.setPath("sessionData", join(onboardingTestRoot, "session"))
  // Logging and the crash reporter come first, before anything that can throw. They used to sit after
  // initializeOldLayoutEligibility, whose first act is to open the settings store — so the one failure that
  // kills the launch outright was also the one failure that left nothing behind to diagnose it with.
  logger = initLogging()
  initCrashReporter()
  // Drains anything the store already recovered from before the logger existed, then reports live.
  onStoreRecovery((report) =>
    writeLog("store", "settings store was unreadable, starting fresh", report, "warn"),
  )
  initializeOldLayoutEligibility(app.getPath("userData"))

  const wslServers = createWslServersController(
    app.getVersion(),
    async (distro) => {
      logger.log("spawning wsl sidecar", { distro })
      return spawnWslSidecar(distro, {
        onLine: (line) => logger.log("wsl sidecar", { distro, stream: line.stream, text: line.text }),
      })
    },
    {
      logger: {
        log: (message, meta) => logger.log(message, meta),
        error: (message, meta) => logger.error(message, meta),
      },
    },
  )
  const stopSidecars = async () => {
    await killSidecar()
    wslServers.stopAll()
  }
  const relaunch = () => {
    setAppQuitting()
    void stopSidecars().finally(() => {
      app.relaunch()
      app.quit()
    })
  }

  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  } catch (error) {
    logger.warn("failed to load system certificates", error)
  }

  logger.log("app starting", {
    version: app.getVersion(),
    packaged: app.isPackaged,
    onboardingTest: Boolean(onboardingTestRoot),
  })

  ensureLoopbackNoProxy()
  useEnvProxy()
  app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>")
  const features = app.commandLine.getSwitchValue("enable-features")
  app.commandLine.appendSwitch("enable-features", features ? `${jsCallStackFeature},${features}` : jsCallStackFeature)
  if (!app.isPackaged) app.commandLine.appendSwitch("remote-debugging-port", "9222")

  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  // Windows/Linux hand the deep link to the *first* instance as an argv entry.
  // That instance owns the single-instance lock, so "second-instance" never
  // fires for it and the URL would be dropped on a cold start. macOS uses the
  // "open-url" event below instead, which does fire on cold start.
  {
    const urls = collectDeepLinkArgs(process.argv)
    if (urls.length) {
      logger.log("deep link received via launch argv", { urls })
      emitDeepLinks(urls)
    }
  }

  const shellEnv = preferAppEnv(app.getPath("userData"))

  app.on("second-instance", (_event: Event, argv: string[]) => {
    const urls = collectDeepLinkArgs(argv)
    if (urls.length) {
      logger.log("deep link received via second-instance", { urls })
      emitDeepLinks(urls)
    }
    const win = getLastFocusedWindow()
    if (win) {
      win.show()
      win.focus()
    }
  })

  app.on("open-url", (event: Event, url: string) => {
    event.preventDefault()
    logger.log("deep link received via open-url", { url })
    emitDeepLinks([url])
  })

  app.on("before-quit", () => {
    setAppQuitting()
    void stopSidecars()
  })

  app.on("will-quit", () => {
    setAppQuitting()
    void stopSidecars()
  })

  app.on("child-process-gone", (_event, details) => {
    writeLog("utility", "child process gone", { details }, "error")
  })

  app.on("render-process-gone", (_event, webContents, details) => {
    writeLog("window", "app render process gone", { url: safeWebContentsURL(webContents), details }, "error")
  })

  setRelaunchHandler(() => {
    relaunch()
  })

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      setAppQuitting()
      void stopSidecars().finally(() => app.quit())
    })
  }

  const serverReady = Deferred.makeUnsafe<ServerReadyData, unknown>()
  // Constructed before the seeds run and before any window exists. The renderer subscribes late and gets the
  // current state replayed, which is the whole point: on a fresh install the copying is already underway by
  // the time there is anything to show it in.
  const setupProgress = createSetupProgress()

  yield* Effect.promise(() => app.whenReady())

  yield* Effect.promise(() => cleanupStoreFiles(app.getPath("userData"))).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        if (result.deleted.length === 0) return
        logger.log("cleaned scoped store files", { count: result.deleted.length, scanned: result.scanned })
      }),
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("failed to clean scoped store files", error)
      }),
    ),
  )
  app.setAsDefaultProtocolClient("hypercode")
  registerRendererProtocol()
  setDockIcon()
  const updater = setupAutoUpdater(stopSidecars)
  const pluginUpdater = createPluginUpdaterController({
    // App Store builds are updated by the store; the plugin channel downloads executable payloads at
    // runtime, which guideline 2.5.2 does not allow, so it stays off there.
    enabled: UPDATER_ENABLED && !process.mas,
    appVersion: app.getVersion(),
    cacheDir: cacheDir(),
    platform: `${process.platform}-${process.arch}`,
    log: logger,
  })
  const menuDeps = {
    trigger: (id: string) => {
      const win = getLastFocusedWindow()
      if (win) sendMenuCommand(win, id)
    },
    checkForUpdates: () => void showUpdaterDialog(updater, true),
    relaunch,
  }
  registerIpcHandlers({
    killSidecar: () => killSidecar(),
    relaunch,
    awaitInitialization: Effect.fnUntraced(
      function* () {
        logger.log("awaiting server ready")
        const res = yield* Deferred.await(serverReady)
        logger.log("server ready", { url: res.url })
        return res
      },
      (e) => Effect.runPromise(e),
    ),
    consumeInitialDeepLinks: () => pendingDeepLinks.splice(0),
    getDefaultServerUrl: () => getDefaultServerUrl(),
    setDefaultServerUrl: (url) => setDefaultServerUrl(url),
    isFirstLaunchOnboardingPending,
    finishFirstLaunchOnboarding,
    isOldLayoutEligible,
    getDisplayBackend: async () => null,
    setDisplayBackend: async () => undefined,
    checkAppExists: (appName) => checkAppExists(appName),
    resolveAppPath: async (appName) => resolveAppPath(appName),
    updater,
    pluginUpdater,
    setupProgress,
    showUpdater: () => showUpdaterDialog(updater, true),
    setBackgroundColor: (color) => setBackgroundColor(color),
    exportDebugLogs: () => exportDebugLogs(),
    recordFatalRendererError: (error) => writeLog("renderer", "fatal renderer error", { ...error }, "error"),
    setNativeTranslations: (bundle) => {
      if (setNativeTranslations(bundle)) createMenu(menuDeps)
    },
  })
  registerWslIpcHandlers(wslServers)
  if (!process.mas) {
    void updater.start()
    void pluginUpdater.start()
    const updateTimer = setInterval(() => void updater.check(), 10 * 60 * 1000)
    updateTimer.unref()
    app.once("will-quit", () => clearInterval(updateTimer))
  }
  // Subscription license state at boot: seeds machine id + trial start on first run and, when a key is
  // stored, verifies it against the billing backend in the background. Non-blocking and non-fatal — an
  // unreachable or unconfigured billing endpoint must never hold up launch (grace handling is in license.ts).
  void getLicenseStatus()
    .then((status) =>
      logger.log("license state at boot", {
        decision: status.decision,
        hasKey: status.hasKey,
        needsAttention: status.needsAttention,
      }),
    )
    .catch((error) => logger.warn("failed to read license state at boot", error))
  yield* Effect.promise(() => startNetLog()).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("failed to start net log", error)
      }),
    ),
  )

  app.on("window-all-closed", () => {
    if (process.platform === "darwin") return
    app.quit()
  })
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length > 0) return
    restoreMainWindows()
  })

  // Open the window here — before the payload copy below, not after it.
  //
  // A fresh install spends over a minute moving a 44 MB skill library and a 215 MB plugin tree out of the
  // app bundle. With window creation at the end of startup the user had a dock icon and nothing else for
  // that whole time, which reads as a failed install; clicking the icon again did nothing, because the
  // single-instance lock silently quits the second process. It also made the renderer's own waiting UI
  // unreachable — awaitInitialization, the splash and the retry screen exist for exactly this wait, but
  // serverReady was always already resolved by the time anything asked.
  //
  // Everything the window needs is in place by now: registerRendererProtocol() for the oc:// scheme it
  // loads from, and registerIpcHandlers() for the calls it makes on boot. Nothing below this line depends
  // on a window existing, and nothing above it depends on the payloads being present.
  const windows = restoreMainWindows()
  if (windows.length) createMenu(menuDeps)

  // Runs before the embedded server starts so the skill library is on disk by the time the engine scans for
  // it. Failures are logged, never fatal: a missing skill library degrades the product, a failed launch ends
  // it. Only the "hypercode-" namespaces are replaced, so this cannot clobber skills the user wrote.
  yield* Effect.promise(() =>
    installBundledSkills(logger, (done, total) => setupProgress.advance("skills", done, total)),
  ).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("failed to install bundled skills", error)
      }),
    ),
  )
  // Must land before the sidecar starts: once the engine loads config it resolves the plugin list, and a
  // cache miss there costs the user minutes of silence. Seeding first turns that resolution into a stat().
  // Same failure posture as the skills above — a missing plugin degrades the product, a failed launch ends it.
  yield* Effect.promise(() => recoverPluginTransaction(cacheDir()))
  yield* Effect.promise(() =>
    seedBundledPlugin({
      source: resolveBundledPluginSource({ resourcesPath: process.resourcesPath, appPath: app.getAppPath() }),
      cacheDir: cacheDir(),
      configDir: configDir(),
      version: app.getVersion(),
      log: logger,
      onProgress: (files) => setupProgress.advance("plugin", files),
    }),
  ).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("failed to seed bundled plugin", error)
      }),
    ),
  )
  // OMA's own config defaults Sisyphus as the primary agent. Add the primary builder/plan modes once,
  // without replacing the user's model choices, so the session picker can offer both work modes.
  yield* Effect.promise(() => ensureWorkModes({ log: logger })).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("failed to ensure OpenCode work modes", error)
      }),
    ),
  )
  // The engine must be stopped while this runs. Do it before the sidecar opens
  // the database; it is a no-op until the file crosses the size threshold.
  maintainDatabase()

  // Both payloads are on disk. Silent unless one of them actually announced work, so an ordinary launch
  // never shows the preparation screen at all.
  setupProgress.finish()

  const loadingTask = yield* Effect.gen(function* () {
    logger.log("sidecar connection started", { version: SIDECAR_VERSION })

    ensureLoopbackNoProxy()
    useEnvProxy()

    if (SIDECAR_VERSION === "v2") {
      logger.log("spawning v2 sidecar")
      const sidecar = yield* Effect.promise(() => startBackgroundCli(logger, shellEnv?.XDG_STATE_HOME))
      yield* Deferred.succeed(serverReady, {
        url: sidecar.url,
        username: sidecar.username,
        password: sidecar.password,
      })

      if (process.platform === "win32") {
        void wslServers.initialize().catch((error) => logger.error("wsl server initialization failed", error))
      }

      logger.log("loading task finished")
      return
    }

    const port = yield* Effect.gen(function* () {
      const fromEnv = process.env.OPENCODE_PORT
      if (fromEnv) {
        const parsed = Number.parseInt(fromEnv, 10)
        if (!Number.isNaN(parsed)) return parsed
      }

      const res = yield* Deferred.make<number, unknown>()
      const socket = createServer()
      socket.on("error", (e) => Deferred.failSync(res, () => e))
      socket.listen(0, "127.0.0.1", () => {
        const address = socket.address()
        if (typeof address !== "object" || !address) {
          socket.close()
          Deferred.failSync(res, () => new Error("Failed to get port"))
          return
        }
        const port = address.port
        socket.close(() => Effect.runSync(Deferred.succeed(res, port)))
      })

      return yield* Deferred.await(res)
    })
    const hostname = "127.0.0.1"
    const url = `http://${hostname}:${port}`
    const password = randomUUID()

    logger.log("spawning sidecar", { url })
    const { listener, health } = yield* Effect.promise(() =>
      spawnLocalServer(hostname, port, password, {
        userDataPath: app.getPath("userData"),
        onStdout: (message) => writeLog("server", "stdout", { message }),
        onStderr: (message) => writeLog("server", "stderr", { message }, "warn"),
        onExit: (code) => writeLog("utility", "sidecar exited", { code }, "warn"),
      }),
    )
    server = listener
    yield* Deferred.succeed(serverReady, {
      url,
      // Must match what sidecar.ts hands Server.listen(); the engine compares usernames exactly.
      username: SERVER_USERNAME,
      password,
    })

    if (process.platform === "win32") {
      void wslServers.initialize().catch((error) => logger.error("wsl server initialization failed", error))
    }

    yield* Effect.promise(() => health.wait).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch((e) =>
        Effect.sync(() => {
          logger.error("sidecar health check failed", e.toString())
        }),
      ),
    )

    logger.log("loading task finished")
  }).pipe(forwardInitializationFailure(serverReady), Effect.forkChild)

  // The await stays: loadingTask is forked into this scope, so returning without it would interrupt the
  // sidecar startup it is running. The window is already open by now.
  yield* Fiber.await(loadingTask)
  yield* Effect.promise(() => markPluginValidated(cacheDir()))
})

Effect.runFork(main)
