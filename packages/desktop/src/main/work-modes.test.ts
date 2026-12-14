import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ensureWorkModes, stripJsonc, workModesFile } from "./work-modes"

async function tempFile() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hc-work-modes-"))
  return { dir, file: path.join(dir, ".omo", "omo.jsonc") }
}

describe("stripJsonc", () => {
  test("removes comments but keeps // inside schema URLs", () => {
    const text = `// header\n{"$schema":"https://example.test/schema.json" /* inline */}`
    expect(stripJsonc(text)).toBe(`\n{"$schema":"https://example.test/schema.json" }`)
  })
})

describe("workModesFile", () => {
  test("prefers omo.jsonc and falls back to an existing omo.json", async () => {
    const { dir } = await tempFile()
    await mkdir(dir, { recursive: true })
    expect(workModesFile({ dir })).toBe(path.join(dir, "omo.jsonc"))
    await writeFile(path.join(dir, "omo.json"), "{}", "utf8")
    expect(workModesFile({ dir })).toBe(path.join(dir, "omo.json"))
    await writeFile(path.join(dir, "omo.jsonc"), "{}", "utf8")
    expect(workModesFile({ dir })).toBe(path.join(dir, "omo.jsonc"))
    await rm(dir, { recursive: true, force: true })
  })
})

describe("ensureWorkModes", () => {
  test("creates the OMA config with the primary builder and native plan", async () => {
    const { dir, file } = await tempFile()
    const result = await ensureWorkModes({ file })
    expect(result.changed).toBe(true)
    const config = JSON.parse(await readFile(file, "utf8"))
    expect(config["[opencode]"].sisyphus_agent).toEqual({
      default_builder_enabled: true,
      replace_plan: false,
    })
    await rm(dir, { recursive: true, force: true })
  })

  test("preserves existing models and comments while adding the defaults", async () => {
    const { dir, file } = await tempFile()
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      `// OMO configuration\n{"[opencode]":{"agents":{"sisyphus":{"model":"deepseek/v4"}}}}`,
      "utf8",
    )
    const result = await ensureWorkModes({ file })
    expect(result.changed).toBe(true)
    const config = JSON.parse(await readFile(file, "utf8"))
    expect(config["[opencode]"].agents.sisyphus.model).toBe("deepseek/v4")
    expect(config["[opencode]"].sisyphus_agent).toEqual({
      default_builder_enabled: true,
      replace_plan: false,
    })
    await rm(dir, { recursive: true, force: true })
  })

  test("edits an existing omo.json instead of shadowing it with a new omo.jsonc", async () => {
    const { dir } = await tempFile()
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "omo.json"), `{"[opencode]":{"agents":{}}}`, "utf8")
    const result = await ensureWorkModes({ dir })
    expect(result.changed).toBe(true)
    expect(result.file).toBe(path.join(dir, "omo.json"))
    expect(existsSync(path.join(dir, "omo.jsonc"))).toBe(false)
    const config = JSON.parse(await readFile(path.join(dir, "omo.json"), "utf8"))
    expect(config["[opencode]"].sisyphus_agent).toEqual({
      default_builder_enabled: true,
      replace_plan: false,
    })
    await rm(dir, { recursive: true, force: true })
  })

  test("does not touch a config that already chooses its work modes", async () => {
    const { dir, file } = await tempFile()
    await mkdir(path.dirname(file), { recursive: true })
    const original = `{"[opencode]":{"sisyphus_agent":{"default_builder_enabled":false,"replace_plan":true}}}`
    await writeFile(file, original, "utf8")
    const result = await ensureWorkModes({ file })
    expect(result.changed).toBe(false)
    expect(await readFile(file, "utf8")).toBe(original)
    await rm(dir, { recursive: true, force: true })
  })

  test("leaves an unparseable config alone", async () => {
    const { dir, file } = await tempFile()
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "{ not json", "utf8")
    const result = await ensureWorkModes({ file })
    expect(result.changed).toBe(false)
    expect(await readFile(file, "utf8")).toBe("{ not json")
    await rm(dir, { recursive: true, force: true })
  })
})
