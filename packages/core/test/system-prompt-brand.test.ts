import { expect, test } from "bun:test"
import path from "node:path"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

const promptFiles = [
  "src/session/runner/prompt/system.txt",
  "src/plugin/system-prompt/gpt.txt",
  "src/plugin/system-prompt/gpt-astra.txt",
  "src/plugin/system-prompt/gpt-6.2.txt",
]

test("agent system prompts identify the product as HyperCode", async () => {
  const root = path.resolve(import.meta.dir, "..")
  for (const file of promptFiles) {
    const text = await Bun.file(path.join(root, file)).text()
    expect(text.startsWith("You are HyperCode, an AI agent running in HyperCode")).toBe(true)
    expect(text).not.toContain("running in OpenCode")
  }
  const rendered = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(rendered).toContain("You are HyperCode")
  expect(rendered).not.toContain("running in OpenCode")
})
