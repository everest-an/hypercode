import { describe, expect, test } from "bun:test"
import { hasCustomAgent, resolveAgent, selectableAgents } from "./local-agent"

describe("hasCustomAgent", () => {
  test("detects explicitly custom agents", () => {
    expect(hasCustomAgent([{ native: true }, { native: false }])).toBe(true)
  })

  test("ignores built-in and unclassified agents", () => {
    expect(hasCustomAgent([{ native: true }, {}])).toBe(false)
  })
})

describe("selectableAgents", () => {
  // The real /agent payload from oh-my-openagent 5.1.34 with the primary builder enabled: native
  // `build` is demoted to a subagent, `plan` stays a primary agent, and every plugin agent is listed
  // twice (built-in definition and config override).
  const agents = [
    { name: "Sisyphus - ultraworker", mode: "primary", hidden: null, native: false },
    { name: "Sisyphus - ultraworker", mode: "primary", hidden: true, native: false },
    { name: "Prometheus - Plan Builder", mode: "primary", hidden: null, native: false },
    { name: "Prometheus - Plan Builder", mode: "primary", hidden: true, native: false },
    { name: "OpenCode-Builder", mode: "all", hidden: null, native: false },
    { name: "build", mode: "subagent", hidden: true, native: true },
    { name: "compaction", mode: "primary", hidden: true, native: true },
    { name: "plan", mode: "primary", native: true },
    { name: "explore", mode: "subagent", hidden: false, native: true },
  ]

  test("lists only agents that can own a session, once each", () => {
    expect(selectableAgents(agents).map((agent) => agent.name)).toEqual([
      "Sisyphus - ultraworker",
      "Prometheus - Plan Builder",
      "OpenCode-Builder",
      "plan",
    ])
  })

  test("keeps the native build work mode when it is still primary, without duplicating it", () => {
    const nativeOnly = [
      { name: "build", mode: "primary", hidden: true, native: true },
      { name: "plan", mode: "primary", hidden: true, native: true },
      { name: "summary", mode: "primary", hidden: true, native: true },
    ]
    expect(selectableAgents(nativeOnly).map((agent) => agent.name)).toEqual(["build", "plan"])
  })

  test("does not show the replacement builder next to native build", () => {
    const withBuilder = [
      { name: "build", mode: "primary", native: true },
      { name: "OpenCode-Builder", mode: "all", native: false },
    ]
    expect(selectableAgents(withBuilder).map((agent) => agent.name)).toEqual(["OpenCode-Builder"])
  })
})

describe("resolveAgent", () => {
  test("uses the requested available agent", () => {
    expect(resolveAgent([{ name: "plan" }, { name: "build" }, { name: "custom" }], "custom")?.name).toBe(
      "custom",
    )
  })

  test("defaults to build", () => {
    expect(resolveAgent([{ name: "plan" }, { name: "build" }, { name: "custom" }])?.name).toBe("build")
  })

  test("uses the first agent when build is unavailable", () => {
    expect(resolveAgent([{ name: "custom" }], "missing")?.name).toBe("custom")
  })

  test("prefers the primary OpenCode-Builder when the plugin provides it", () => {
    const withBuilder = [{ name: "Sisyphus - ultraworker" }, { name: "OpenCode-Builder" }, { name: "plan" }]
    expect(resolveAgent(withBuilder)?.name).toBe("OpenCode-Builder")
  })
})
