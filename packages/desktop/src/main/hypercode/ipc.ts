import { app, ipcMain, shell } from "electron"
import os from "node:os"
import path from "node:path"
import { activateLicenseKey, clearLicenseKey, getLicenseStatus } from "./license-state"
import { checkGatewayBalance, connectGateway } from "./gateway-connect"

// The engine resolves its directories through xdg-basedir with the app name `hypercode`
// (packages/core/src/global.ts). Keep these helpers character-identical to its rules.
function configDir() {
  const override = process.env["OPENCODE_CONFIG_DIR"]
  if (override) return override
  const xdg = process.env["XDG_CONFIG_HOME"]
  if (xdg) return path.join(xdg, "opencode")
  return path.join(os.homedir(), ".config", "opencode")
}

function dataDir() {
  const xdg = process.env["XDG_DATA_HOME"]
  if (xdg) return path.join(xdg, "opencode")
  return path.join(os.homedir(), ".local", "share", "opencode")
}

let registered = false

export function registerHypercodeIpc() {
  if (registered) return
  registered = true

  ipcMain.handle("hypercode-license-status", () => getLicenseStatus())
  ipcMain.handle("hypercode-license-activate", (_event, key: unknown) => activateLicenseKey(String(key ?? "")))
  ipcMain.handle("hypercode-license-clear", () => clearLicenseKey())

  ipcMain.handle("hypercode-gateway-connect", async () => {
    try {
      return await connectGateway({
        fetchImpl: ((url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
          fetch(url, init) as any) as any,
        configDir: configDir(),
        dataDir: dataDir(),
        openExternal: (url: string) => shell.openExternal(url),
        log: {
          log: (message: string, extra?: unknown) => console.log("[hypercode]", message, extra ?? ""),
          warn: (message: string, extra?: unknown) => console.warn("[hypercode]", message, extra ?? ""),
        },
      })
    } catch (error) {
      console.warn("[hypercode] gateway connect failed", error)
      return { status: "cancelled", reason: "request-failed" }
    }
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
