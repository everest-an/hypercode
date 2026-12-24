import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { migrateLegacyServiceFiles, serviceFile } from "./service-file"

const env = { ...process.env }
const dirs: string[] = []

afterEach(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
  for (const key of [
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_DESKTOP_SERVER_CHANNEL",
    "OPENCODE_DESKTOP_REUSE_SERVICE_FILE",
    "OPENCODE_DESKTOP_REUSE_SERVER",
  ]) {
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
})

function tempRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "hypercode-service-files-"))
  dirs.push(root)
  return root
}

describe("serviceFile", () => {
  test("matches the bundled CLI registration name for each channel", () => {
    process.env.XDG_STATE_HOME = "/state"
    delete process.env.OPENCODE_DESKTOP_SERVER_CHANNEL

    expect(serviceFile("prod")).toBe(path.join("/state", "hypercode", "service-prod.json"))
    expect(serviceFile("local")).toBe(path.join("/state", "hypercode", "service-local.json"))
    expect(serviceFile("dev")).toBe(path.join("/state", "hypercode", "service.json"))
    expect(serviceFile("beta")).toBe(path.join("/state", "hypercode", "service.json"))
  })

  test("local server channel overrides the desktop channel", () => {
    process.env.XDG_STATE_HOME = "/state"
    process.env.OPENCODE_DESKTOP_SERVER_CHANNEL = "local"

    expect(serviceFile("prod")).toBe(path.join("/state", "hypercode", "service-local.json"))
  })

  test("reused development servers use the configured registration file", () => {
    process.env.OPENCODE_DESKTOP_REUSE_SERVICE_FILE = "/custom/service.json"
    expect(serviceFile("prod", true)).toBe("/custom/service.json")
    delete process.env.OPENCODE_DESKTOP_REUSE_SERVICE_FILE
    expect(serviceFile("prod", true)).toBeUndefined()
  })

  test("migrates legacy opencode registrations and service configs without overwriting current files", () => {
    const root = tempRoot()
    process.env.XDG_STATE_HOME = path.join(root, "state")
    process.env.XDG_CONFIG_HOME = path.join(root, "config")
    delete process.env.OPENCODE_CONFIG_DIR
    delete process.env.OPENCODE_DESKTOP_REUSE_SERVER

    const legacyState = path.join(root, "state", "opencode")
    const currentState = path.join(root, "state", "hypercode")
    const legacyConfig = path.join(root, "config", "opencode")
    const currentConfig = path.join(root, "config", "hypercode")
    for (const dir of [legacyState, currentState, legacyConfig, currentConfig]) mkdirSync(dir, { recursive: true })

    writeFileSync(path.join(legacyState, "service-prod.json"), JSON.stringify({ pid: 42 }))
    writeFileSync(path.join(legacyState, "service.json"), JSON.stringify({ pid: 43 }))
    writeFileSync(path.join(currentState, "service-prod.json"), JSON.stringify({ pid: 7 }))
    writeFileSync(path.join(legacyState, "other.json"), JSON.stringify({ keep: false }))
    writeFileSync(path.join(legacyConfig, "service-prod.json"), JSON.stringify({ port: 13420 }))
    writeFileSync(path.join(legacyConfig, "opencode.json"), JSON.stringify({ provider: { deepseek: {} } }))
    writeFileSync(path.join(currentConfig, "opencode.json"), JSON.stringify({ provider: { keep: {} } }))
    writeFileSync(path.join(legacyConfig, "opencode.jsonc"), "{ // old provider config\n}")

    migrateLegacyServiceFiles()

    expect(readFileSync(path.join(currentState, "service-prod.json"), "utf8")).toBe(JSON.stringify({ pid: 7 }))
    expect(readFileSync(path.join(currentState, "service.json"), "utf8")).toBe(JSON.stringify({ pid: 43 }))
    expect(readFileSync(path.join(currentConfig, "service-prod.json"), "utf8")).toBe(JSON.stringify({ port: 13420 }))
    expect(readFileSync(path.join(currentConfig, "opencode.json"), "utf8")).toBe(JSON.stringify({ provider: { keep: {} } }))
    expect(readFileSync(path.join(currentConfig, "opencode.jsonc"), "utf8")).toBe("{ // old provider config\n}")
    expect(() => readFileSync(path.join(currentState, "other.json"), "utf8")).toThrow()
  })

  test("does not migrate while reusing a development server", () => {
    const root = tempRoot()
    process.env.XDG_STATE_HOME = path.join(root, "state")
    process.env.OPENCODE_DESKTOP_REUSE_SERVER = "1"
    const legacyState = path.join(root, "state", "opencode")
    mkdirSync(legacyState, { recursive: true })
    writeFileSync(path.join(legacyState, "service-prod.json"), JSON.stringify({ pid: 42 }))

    migrateLegacyServiceFiles()

    expect(() => readFileSync(path.join(root, "state", "hypercode", "service-prod.json"), "utf8")).toThrow()
  })
})
