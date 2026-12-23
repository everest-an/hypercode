import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { managedPortOwner, removeRegistrationForPid } from "./port-conflict"

const dirs: string[] = []

afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const userData = "/Users/zhangwenxin/Library/Application Support/ai.awareliquid.hypercode"

const conflict = (command: string, pid = 86525) =>
  new Error(
    [
      "Server process exited with code 1",
      "Error: Managed service port 13420 on 127.0.0.1 is already in use by PID " +
        `${pid} (${command}). Configure another port with 'opencode service set port <port>' and start service again.`,
    ].join("\n"),
  )

describe("managedPortOwner", () => {
  test("recognizes the bundled HyperCode CLI holding the port", () => {
    const error = conflict(
      `${userData}/cli/0.0.0-prod-10-arm64/opencode-cli serve --hostname 127.0.0.1 --port 13420`,
    )
    expect(managedPortOwner(error, { userData, platform: "darwin" })).toBe(86525)
  })

  test("recognizes the current userData path even when it is outside the default app name", () => {
    const custom = "/tmp/custom user data"
    const error = conflict(`${custom}/cli/1.0.0-arm64/opencode-cli serve --service`)
    expect(managedPortOwner(error, { userData: custom, platform: "darwin" })).toBe(86525)
  })

  test("does not claim an unrelated service on the same port", () => {
    const error = conflict("/usr/local/bin/opencode-cli serve --service")
    expect(managedPortOwner(error, { userData, platform: "darwin" })).toBeUndefined()
  })

  test("does not claim non-serve processes or other errors", () => {
    expect(
      managedPortOwner(conflict(`${userData}/cli/1.0.0-arm64/opencode-cli --version`), {
        userData,
        platform: "darwin",
      }),
    ).toBeUndefined()
    expect(managedPortOwner(new Error("Managed service port 13420 is already in use by another process"), {
      userData,
      platform: "darwin",
    })).toBeUndefined()
  })

  test("does not parse PID messages on Windows", () => {
    const error = conflict(`${userData}/cli/1.0.0-arm64/opencode-cli serve --service`)
    expect(managedPortOwner(error, { userData, platform: "win32" })).toBeUndefined()
  })
})

describe("removeRegistrationForPid", () => {
  test("removes a registration only for the stopped PID", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hypercode-port-conflict-"))
    dirs.push(dir)
    const file = path.join(dir, "service-prod.json")
    writeFileSync(file, JSON.stringify({ pid: 41 }))
    expect(removeRegistrationForPid(file, 40)).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ pid: 41 }))
    expect(removeRegistrationForPid(file, 41)).toBe(true)
    expect(() => readFileSync(file, "utf8")).toThrow()
  })
})
