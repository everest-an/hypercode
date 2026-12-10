import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { app, utilityProcess } from "electron"
import type { Details, UtilityProcess } from "electron"
import { getLogger } from "./logging"
import { SERVER_USERNAME } from "./server-credentials"
import { getUserShell, loadShellEnv } from "./shell-env"
import { getStore } from "./store"
import { DEFAULT_SERVER_URL_KEY } from "./store-keys"

export type HealthCheck = { wait: Promise<void> }

type SidecarMessage =
  | { type: "ready" }
  | { type: "stopped" }
  | { type: "error"; error: { message: string; stack?: string } }

export type SidecarListener = { stop: () => Promise<void> }

const SIDECAR_SERVICE_NAME = "opencode server"
const SIDECAR_START_STALL_TIMEOUT = 60_000
const SIDECAR_STOP_TIMEOUT = 6_000
// Long agent sessions hold tool output, file reads and model history in memory.
// Electron's utility process otherwise inherits a much smaller default V8 heap
// and aborts with 0xE0000008 (V8 OOM) while the CLI, which runs in Bun, keeps
// going. The limit is deliberately generous but bounded; 0 disables restarts.
const SIDECAR_HEAP_MB = Math.max(
  1024,
  Number(process.env.HYPERCODE_SERVER_HEAP_MB ?? 8192) || 8192,
)
const configuredRestarts = Number(process.env.HYPERCODE_SERVER_RESTARTS ?? 20)
const SIDECAR_RESTART_LIMIT = Number.isFinite(configuredRestarts)
  ? Math.max(0, Math.trunc(configuredRestarts))
  : 20
const SIDECAR_RESTART_BASE_MS = 1_000
const SIDECAR_RESTART_MAX_MS = 30_000
const SIDECAR_HEALTH_INTERVAL_MS = 30_000
const SIDECAR_HEALTH_FAILURE_LIMIT = 3

type SpawnLocalServerOptions = {
  userDataPath: string
  onStdout?: (message: string) => void
  onStderr?: (message: string) => void
  onExit?: (code: number) => void
}

export function getDefaultServerUrl(): string | null {
  const value = getStore().get(DEFAULT_SERVER_URL_KEY)
  return typeof value === "string" ? value : null
}

export function setDefaultServerUrl(url: string | null) {
  if (url) {
    getStore().set(DEFAULT_SERVER_URL_KEY, url)
    return
  }

  getStore().delete(DEFAULT_SERVER_URL_KEY)
}

export function preferAppEnv(userDataPath: string) {
  const shell = process.platform === "win32" ? null : getUserShell()
  const shellEnv = shell ? loadShellEnv(shell, getLogger()) : null
  Object.assign(process.env, {
    ...shellEnv,
    OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
    OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
    OPENCODE_CLIENT: "desktop",
    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? userDataPath,
  })
  return shellEnv
}

export async function spawnLocalServer(
  hostname: string,
  port: number,
  password: string,
  options: SpawnLocalServerOptions,
) {
  const sidecar = join(dirname(fileURLToPath(import.meta.url)), "sidecar.js")
  let stopping = false
  let stoppingPromise: Promise<void> | undefined
  let restarts = 0
  let restartPending = false
  let active: ChildHandle | undefined
  let healthFailures = 0
  let healthTimer: NodeJS.Timeout | undefined

  const stopHealthMonitor = () => {
    if (healthTimer) clearInterval(healthTimer)
    healthTimer = undefined
    healthFailures = 0
  }

  const startHealthMonitor = (handle: ChildHandle) => {
    stopHealthMonitor()
    const timer = setInterval(async () => {
      if (stopping || restartPending || active !== handle || handle.isExited()) return
      if (await checkHealth(`http://${hostname}:${port}`, password)) {
        healthFailures = 0
        return
      }
      healthFailures += 1
      options.onStderr?.(
        `sidecar health check failed (${healthFailures}/${SIDECAR_HEALTH_FAILURE_LIMIT})`,
      )
      if (healthFailures < SIDECAR_HEALTH_FAILURE_LIMIT) return
      healthFailures = 0
      options.onStderr?.("sidecar is unresponsive; restarting")
      try {
        handle.child.kill()
      } catch {}
    }, SIDECAR_HEALTH_INTERVAL_MS)
    timer.unref?.()
    healthTimer = timer
  }

  const forkSidecar = () => {
    const child = utilityProcess.fork(sidecar, [], {
      cwd: process.cwd(),
      env: createSidecarEnv(),
      execArgv: [`--max-old-space-size=${SIDECAR_HEAP_MB}`],
      serviceName: SIDECAR_SERVICE_NAME,
      stdio: "pipe",
    })
    let exited = false
    const exit = defer<number>()
    const onProcessGone = (_event: unknown, details: Details) => {
      if (details.type !== "Utility" || details.name !== SIDECAR_SERVICE_NAME) return
      options.onStderr?.(`utility process gone reason=${details.reason} exitCode=${details.exitCode}`)
    }

    app.on("child-process-gone", onProcessGone)
    child.once("exit", (code) => {
      exited = true
      app.off("child-process-gone", onProcessGone)
      options.onExit?.(code)
      exit.resolve(code)
    })
    child.on("error", (error) =>
      options.onStderr?.(`utility process error: ${serializeError(error).message}`),
    )
    child.stdout?.on("data", (chunk: Buffer) => options.onStdout?.(chunk.toString("utf8").trimEnd()))
    child.stderr?.on("data", (chunk: Buffer) => options.onStderr?.(chunk.toString("utf8").trimEnd()))

    return { child, exit: exit.promise, isExited: () => exited }
  }

  const waitUntilReady = (handle: ChildHandle) =>
    new Promise<void>((resolve, reject) => {
      let done = false
      let timeout: NodeJS.Timeout

      const fail = (error: Error) => {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }
      const cleanup = () => {
        clearTimeout(timeout)
        handle.child.off("message", onMessage)
        handle.child.off("exit", onExit)
      }
      const onMessage = (message: SidecarMessage) => {
        if (message.type === "ready") {
          if (done) return
          done = true
          cleanup()
          resolve()
          return
        }
        if (message.type === "error") {
          fail(Object.assign(new Error(message.error.message), { stack: message.error.stack }))
        }
      }
      const onExit = (code: number) => {
        fail(new Error(`Sidecar exited before ready with code ${code}`))
      }

      timeout = setTimeout(() => {
        fail(new Error(`Sidecar did not become ready within ${SIDECAR_START_STALL_TIMEOUT}ms: ${sidecar}`))
      }, SIDECAR_START_STALL_TIMEOUT)

      handle.child.on("message", onMessage)
      handle.child.on("exit", onExit)
      handle.child.postMessage({
        type: "start",
        hostname,
        port,
        password,
        userDataPath: options.userDataPath,
      })
    })

  const waitForHealth = async (handle: ChildHandle) => {
    const url = `http://${hostname}:${port}`
    while (!handle.isExited()) {
      if (await checkHealth(url, password)) return
      await delay(100)
    }
    throw new Error("Sidecar exited before health check passed")
  }

  const scheduleRestart = () => {
    if (stopping || restartPending || SIDECAR_RESTART_LIMIT === 0) return
    restarts += 1
    if (restarts > SIDECAR_RESTART_LIMIT) {
      stopHealthMonitor()
      options.onStderr?.(`sidecar crashed ${restarts} times; automatic restart stopped`)
      return
    }
    restartPending = true
    const delayMs = Math.min(
      SIDECAR_RESTART_MAX_MS,
      SIDECAR_RESTART_BASE_MS * 2 ** Math.min(restarts - 1, 5),
    )
    options.onStderr?.(`sidecar exited; restarting in ${delayMs}ms (${restarts}/${SIDECAR_RESTART_LIMIT})`)
    setTimeout(() => {
      restartPending = false
      if (stopping) return
      const startedAt = Date.now()
      const handle = forkSidecar()
      active = handle
      handle.exit.then(() => {
        if (stopping) return
        if (Date.now() - startedAt > 60_000) restarts = 0
        scheduleRestart()
      })
      void waitUntilReady(handle)
        .then(() => {
          if (stopping) return
          options.onStderr?.(`sidecar restarted on ${hostname}:${port}`)
          return waitForHealth(handle)
        })
        .then(() => {
          if (!stopping) startHealthMonitor(handle)
        })
        .catch((error) => {
          options.onStderr?.(`sidecar restart failed: ${serializeError(error).message}`)
          if (!handle.isExited()) handle.child.kill()
          scheduleRestart()
        })
    }, delayMs)
  }

  const first = forkSidecar()
  active = first
  try {
    await waitUntilReady(first)
  } catch (error) {
    if (!first.isExited()) first.child.kill()
    throw error
  }

  first.exit.then(() => scheduleRestart())

  const health = {
    wait: waitForHealth(first).then(() => {
      if (!stopping) startHealthMonitor(first)
    }),
  }

  return {
    listener: {
      stop: () => {
        if (stoppingPromise) return stoppingPromise
        stopping = true
        stopHealthMonitor()
        const current = active
        if (!current || current.isExited()) return Promise.resolve()
        current.child.postMessage({ type: "stop" })
        stoppingPromise = Promise.race([
          current.exit.then(() => undefined),
          delay(SIDECAR_STOP_TIMEOUT).then(() => {
            if (!current.isExited()) current.child.kill()
          }),
        ])
        return stoppingPromise
      },
    },
    health,
  }
}

type ChildHandle = {
  child: UtilityProcess
  exit: Promise<number>
  isExited: () => boolean
}

export async function checkHealth(url: string, password?: string | null): Promise<boolean> {
  let healthUrls: URL[]
  try {
    healthUrls = [new URL("/api/health", url), new URL("/global/health", url)]
  } catch {
    return false
  }

  const headers = new Headers()
  if (password) {
    // Deliberately the same constant the renderer is handed, so this check shares its fate. Hardcoding the
    // username here is what let v0.1.8 log `server ready` while every renderer request came back 401: the
    // health check was the only caller that still agreed with the server.
    const auth = Buffer.from(`${SERVER_USERNAME}:${password}`).toString("base64")
    headers.set("authorization", `Basic ${auth}`)
  }

  for (const healthUrl of healthUrls) {
    try {
      const res = await fetch(healthUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(3000),
      })
      if (res.ok) return true
    } catch {}
  }
  return false
}

function createSidecarEnv(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])),
  )
  delete env.DEBUG
  if (process.platform === "linux") delete env.LD_PRELOAD
  return env
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function serializeError(error: unknown) {
  if (error instanceof Error) return { message: error.message, stack: error.stack }
  return { message: String(error) }
}

function defer<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
