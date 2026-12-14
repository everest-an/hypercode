import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

// oh-my-openagent makes Sisyphus the default and demotes the native build/plan agents unless its own config
// asks for a primary builder. HyperCode's product rule is the opposite for short work: OpenCode Build is the
// default, Sisyphus Ultraworker is selected deliberately for long tasks. This migration keeps that choice in
// OMA's config without overwriting anything the user already set.
const DEFAULTS = {
  default_builder_enabled: true,
  replace_plan: false,
} as const

type Log = {
  log: (message: string, extra?: unknown) => void
  warn: (message: string, extra?: unknown) => void
}

/** Remove JSONC comments without touching `//` inside strings (schema URLs contain them). */
export function stripJsonc(text: string) {
  let out = ""
  let inString = false
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (lineComment) {
      if (char === "\n") {
        lineComment = false
        out += char
      }
      continue
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false
        index += 1
      }
      continue
    }
    if (inString) {
      out += char
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === "/" && next === "/") {
      lineComment = true
      index += 1
      continue
    }
    if (char === "/" && next === "*") {
      blockComment = true
      index += 1
      continue
    }
    out += char
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// oh-my-openagent looks for `omo.jsonc` first and only falls back to `omo.json`. Writing a new
// `omo.jsonc` next to an existing `omo.json` would shadow the user's real configuration, so follow the
// same precedence and edit whichever file the plugin is actually going to read.
export function workModesFile(input?: { file?: string; dir?: string }) {
  if (input?.file) return input.file
  const dir = input?.dir ?? path.join(os.homedir(), ".omo")
  const jsonc = path.join(dir, "omo.jsonc")
  if (existsSync(jsonc)) return jsonc
  const json = path.join(dir, "omo.json")
  if (existsSync(json)) return json
  return jsonc
}

export async function ensureWorkModes(input?: { file?: string; dir?: string; log?: Log }) {
  const file = workModesFile(input)
  const log = input?.log
  if (!existsSync(file)) {
    const config = { "[opencode]": { sisyphus_agent: { ...DEFAULTS } } }
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, "utf8")
    log?.log("created OMA work-mode config", { file })
    return { changed: true, file }
  }

  const raw = await fs.readFile(file, "utf8")
  let config: unknown
  try {
    config = JSON.parse(stripJsonc(raw))
  } catch (error) {
    log?.warn("could not parse OMA config; leaving work modes unchanged", { file, error })
    return { changed: false, file }
  }
  if (!isRecord(config)) {
    log?.warn("OMA config is not an object; leaving work modes unchanged", { file })
    return { changed: false, file }
  }

  const opencode = config["[opencode]"]
  if (opencode !== undefined && !isRecord(opencode)) {
    log?.warn("OMA [opencode] config is not an object; leaving work modes unchanged", { file })
    return { changed: false, file }
  }
  const section = (opencode ?? {}) as Record<string, unknown>
  const agent = section.sisyphus_agent
  if (agent !== undefined && !isRecord(agent)) {
    log?.warn("OMA sisyphus_agent config is not an object; leaving work modes unchanged", { file })
    return { changed: false, file }
  }
  const current = (agent ?? {}) as Record<string, unknown>

  let changed = false
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (current[key] === undefined) {
      current[key] = value
      changed = true
    }
  }
  if (!changed) return { changed: false, file }

  const next = {
    ...config,
    "[opencode]": {
      ...section,
      sisyphus_agent: current,
    },
  }
  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`
  await fs.copyFile(file, backup)
  await fs.writeFile(file, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  log?.log("added OpenCode work modes to OMA config", { file, backup })
  return { changed: true, file, backup }
}
