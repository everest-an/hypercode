import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// The CLI names its service registration file after its build channel: prod/local use
// service-<channel>.json, while latest/dev/beta/next share service.json. Desktop's client must
// poll and stop the same file the bundled CLI actually writes, otherwise a prod desktop build
// waits forever for service.json while the CLI registers service-prod.json.
export function serviceFile(channel: string, reuse = false) {
  if (reuse) return process.env.OPENCODE_DESKTOP_REUSE_SERVICE_FILE || undefined
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  const name =
    process.env.OPENCODE_DESKTOP_SERVER_CHANNEL === "local"
      ? "service-local.json"
      : channel === "prod" || channel === "local"
        ? `service-${channel}.json`
        : "service.json"
  return path.join(stateHome, "hypercode", name)
}

/**
 * Earlier HyperCode builds kept service registrations and service options under `opencode` state/config
 * roots. Copy those files into the current `hypercode` roots before probing or starting a service, so an
 * older still-running service is adopted or stopped instead of leaving its port busy for a new contender.
 */
export function migrateLegacyServiceFiles() {
  if (process.env.OPENCODE_DESKTOP_REUSE_SERVER === "1") return
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  migrateServiceDirectory(path.join(stateHome, "opencode"), path.join(stateHome, "hypercode"))

  if (process.env.OPENCODE_CONFIG_DIR) return
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  migrateServiceDirectory(path.join(configHome, "opencode"), path.join(configHome, "hypercode"))
  migrateConfigFiles(path.join(configHome, "opencode"), path.join(configHome, "hypercode"))
}

const CONFIG_FILES = ["opencode.json", "opencode.jsonc", "hypercode.json", "hypercode.jsonc"]

function migrateConfigFiles(from: string, to: string) {
  for (const name of CONFIG_FILES) {
    const source = path.join(from, name)
    const target = path.join(to, name)
    if (!existsSync(source) || existsSync(target)) continue
    try {
      mkdirSync(to, { recursive: true, mode: 0o700 })
      copyFileSync(source, target)
      chmodSync(target, 0o600)
    } catch {
      // Best effort: a failed copy must not stop the app from starting.
    }
  }
}

function migrateServiceDirectory(from: string, to: string) {
  const entries = readableEntries(from)
  for (const name of entries) {
    if (!/^service(?:-[^/\\]+)?\.json$/.test(name)) continue
    const source = path.join(from, name)
    const target = path.join(to, name)
    if (existsSync(target)) continue
    try {
      mkdirSync(to, { recursive: true, mode: 0o700 })
      copyFileSync(source, target)
      chmodSync(target, 0o600)
    } catch {
      // Best effort: a failed copy must not stop the app from starting a fresh service.
    }
  }
}

function readableEntries(dir: string) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
