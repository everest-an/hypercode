// Electron IPC messages and the legacy auth.json file are untyped boundary inputs; this module validates
// them defensively before handing typed values to the rest of main.
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion */
import { app, ipcMain, shell } from "electron"
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { activateLicenseKey, clearLicenseKey, getLicenseStatus } from "./license-state"
import { checkGatewayBalance, connectGateway } from "./gateway-connect"

function configDir() {
  return process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "hypercode")
    : path.join(os.homedir(), ".config", "hypercode")
}

function dataDir() {
  return process.env.XDG_DATA_HOME
    ? path.join(process.env.XDG_DATA_HOME, "hypercode")
    : path.join(os.homedir(), ".local", "share", "hypercode")
}

function waitOrAbort(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()

  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }

    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

async function readPairedGatewayKey() {
  const raw = await readFile(path.join(dataDir(), "auth.json"), "utf8").catch(() => undefined)

  if (!raw) return undefined
  const parsed: unknown = JSON.parse(raw)

  if (typeof parsed !== "object" || parsed === null) return undefined
  const entry = (parsed as Record<string, unknown>).trust3

  if (typeof entry !== "object" || entry === null) return undefined
  const key = (entry as Record<string, unknown>).key

  return typeof key === "string" && key.length > 0 ? key : undefined
}

let registered = false

let activeGatewayConnect: AbortController | undefined

export function registerHypercodeIpc() {
  if (registered) return
  registered = true

  ipcMain.handle("hypercode-license-status", () => getLicenseStatus())
  ipcMain.handle("hypercode-license-activate", (_event, key: unknown) => activateLicenseKey(String(key ?? "")))
  ipcMain.handle("hypercode-license-clear", () => clearLicenseKey())

  ipcMain.handle("hypercode-gateway-connect", async (event) => {
    activeGatewayConnect?.abort()
    const controller = new AbortController()
    activeGatewayConnect = controller
    const abort = () => controller.abort()
    event.sender.once("destroyed", abort)

    try {
      const gatewayFetch = ((
        url: string,
        init?: { method?: string; headers?: Record<string, string>; body?: string },
      ) => {
        if (controller.signal.aborted) return Promise.reject(new Error("pairing cancelled"))

        return fetch(url, { ...init, signal: controller.signal })
      }) as any

      const result = await connectGateway({
        fetchImpl: gatewayFetch,
        configDir: configDir(),
        dataDir: dataDir(),
        openExternal: (url: string) => shell.openExternal(url),
        onCode: (code) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("hypercode-gateway-code", {
              userCode: code.userCode,
              expiresIn: code.expiresIn,
            })
          }
        },
        sleep: (ms) => waitOrAbort(ms, controller.signal),
        log: {
          log: (message: string, extra?: unknown) => console.log("[hypercode]", message, extra ?? ""),
          warn: (message: string, extra?: unknown) => console.warn("[hypercode]", message, extra ?? ""),
        },
      })

      if (controller.signal.aborted) return { status: "cancelled", reason: "cancelled" }

      if (result.status !== "connected") return result
      const apiKey = await readPairedGatewayKey()

      if (!apiKey) return { status: "cancelled", reason: "credential-not-saved" }

      return { status: "connected", apiKey }
    } catch (error) {
      if (controller.signal.aborted) return { status: "cancelled", reason: "cancelled" }
      console.warn("[hypercode] gateway connect failed", error)

      return { status: "cancelled", reason: "request-failed" }
    } finally {
      event.sender.removeListener("destroyed", abort)

      if (activeGatewayConnect === controller) activeGatewayConnect = undefined
    }
  })

  ipcMain.handle("hypercode-gateway-cancel", () => {
    activeGatewayConnect?.abort()

    return { cancelled: true }
  })

  ipcMain.handle("hypercode-gateway-balance", (_event, options: unknown) => {
    const detail = !(
      typeof options === "object" &&
      options !== null &&
      (options as { detail?: unknown }).detail === false
    )

    return checkGatewayBalance({
      dataDir: dataDir(),
      fetchImpl: ((url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
        fetch(url, init) as any) as any,
      detail,
    })
  })

  ipcMain.handle("hypercode-open-external", async (_event, url: unknown) => {
    const value = String(url ?? "")

    if (/^https?:\/\//i.test(value)) await shell.openExternal(value)
  })

  ipcMain.handle("hypercode-app-info", () => ({
    version: app.getVersion(),
    userData: app.getPath("userData"),
  }))
}
