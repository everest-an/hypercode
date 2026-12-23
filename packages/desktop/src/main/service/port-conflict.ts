import { readFileSync, rmSync } from "node:fs"

const MANAGED_PORT_OWNER =
  /Managed service port \d+ on \S+ is already in use by PID (\d+) \(([\s\S]*)\)\. Configure another port/

export function errorMessage(error: unknown) {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== undefined; depth++) {
    if (current instanceof Error) {
      parts.push(current.message)
      current = current.cause
    } else {
      parts.push(String(current))
      break
    }
  }
  return parts.join("\n")
}

/** PID of the HyperCode-owned CLI process holding the port, when the bind error identifies one. */
export function managedPortOwner(
  error: unknown,
  options: { readonly userData: string; readonly platform?: NodeJS.Platform },
) {
  if (options.platform === "win32") return undefined
  const match = MANAGED_PORT_OWNER.exec(errorMessage(error))
  if (!match) return undefined
  const pid = Number(match[1])
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const command = match[2].replace(/\\/g, "/").replace(/\s+/g, " ").trim()
  const userData = options.userData.replace(/\\/g, "/").replace(/\/+$/, "")
  const owned =
    command.includes("opencode-cli") &&
    /\bserve\b/.test(command) &&
    (command.includes("ai.awareliquid.hypercode") || (userData !== "" && command.includes(userData)))
  return owned ? pid : undefined
}

export async function recoverManagedPortConflict(
  error: unknown,
  options: { readonly file?: string; readonly userData: string; readonly platform?: NodeJS.Platform },
) {
  const pid = managedPortOwner(error, options)
  if (pid === undefined) return false
  if (!(await stopManagedProcess(pid, options.platform ?? process.platform))) return false
  removeRegistrationForPid(options.file, pid)
  return true
}

async function stopManagedProcess(pid: number, platform: NodeJS.Platform) {
  if (platform === "win32") return false
  const running = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM"
    }
  }
  if (!running()) return true
  try {
    process.kill(pid, "SIGTERM")
  } catch {}
  if (await waitForStop(running, 5_000)) return true
  try {
    process.kill(pid, "SIGKILL")
  } catch {}
  return waitForStop(running, 2_000)
}

async function waitForStop(running: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!running()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return !running()
}

export function removeRegistrationForPid(file: string | undefined, pid: number) {
  if (!file) return false
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (typeof parsed !== "object" || parsed === null || !("pid" in parsed) || parsed.pid !== pid) return false
    rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}
