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
  const agents = [
    { name: "compaction", mode: "primary", hidden: true },
    { name: "build", mode: "subagent", hidden: true },
    { name: "plan", mode: "subagent", hidden: true },
    { name: "sisyphus", mode: "primary", hidden: false },
    { name: "explore", mode: "subagent", hidden: false },
  ]

  test("keeps the native build and plan work modes even when the plugin hides them", () => {
    expect(selectableAgents(agents).map((agent) => agent.name)).toEqual(["build", "plan", "sisyphus"])
  })

  test("does not show both build and the plugin's OpenCode-Builder replacement", () => {
    const withBuilder = [...agents, { name: "OpenCode-Builder", mode: "primary", hidden: false }]
    expect(selectableAgents(withBuilder).map((agent) => agent.name)).toEqual([
      "plan",
      "sisyphus",
      "OpenCode-Builder",
    ])
  })
})

describe("resolveAgent", () => {
  const agents = [{ name: "plan" }, { name: "build" }, { name: "custom" }]

  test("uses the requested available agent", () => {
    expect(resolveAgent(agents, "custom")?.name).toBe("custom")
  })

  test("defaults to build", () => {
    expect(resolveAgent(agents)?.name).toBe("build")
    expect(resolveAgent(agents, "missing")?.name).toBe("build")
  })

  test("uses the first agent when build is unavailable", () => {
    expect(resolveAgent([{ name: "custom" }], "missing")?.name).toBe("custom")
  })

  test("prefers the primary OpenCode-Builder when the plugin provides it", () => {
    const withBuilder = [{ name: "sisyphus" }, { name: "OpenCode-Builder" }, { name: "build" }]
    expect(resolveAgent(withBuilder)?.name).toBe("OpenCode-Builder")
  })
})
