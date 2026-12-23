import { afterEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { serviceFile } from "./service-file"

const env = { ...process.env }

afterEach(() => {
  for (const key of ["XDG_STATE_HOME", "OPENCODE_DESKTOP_SERVER_CHANNEL", "OPENCODE_DESKTOP_REUSE_SERVICE_FILE"]) {
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
})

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
})
