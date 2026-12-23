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
