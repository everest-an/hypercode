import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sanitizeNoteTitle, saveVaultNote } from "./vault-note"

function withVault(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "vault-note-"))
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("sanitizeNoteTitle", () => {
  test("strips path and Obsidian-forbidden characters", () => {
    expect(sanitizeNoteTitle("  Session: fix #42 / [[Links]]  ")).toBe("Session fix 42 Links")
  })

  test("falls back when nothing is left", () => {
    expect(sanitizeNoteTitle("///")).toBe("Note")
  })
})

describe("saveVaultNote", () => {
  test("writes a dated note into melting-asphalt with source frontmatter", () => {
    withVault((root) => {
      const result = saveVaultNote({
        root,
        title: "Caching decision",
        content: "Use SQLite.\n\nSee [[Welcome]].",
        source: "https://example.com/article",
        tags: ["decision", "vault"],
        date: "2026-12-15",
      })
      expect(result).toEqual({ ok: true, path: "melting-asphalt/Caching decision.md" })
      const text = readFileSync(join(root, "melting-asphalt", "Caching decision.md"), "utf8")
      expect(text).toContain("date: 2026-12-15")
      expect(text).toContain('source: "https://example.com/article"')
      expect(text).toContain('tags: ["decision", "vault"]')
      expect(text).toContain("# Caching decision")
      expect(text).toContain("Use SQLite.")
    })
  })

  test("never clobbers an existing note", () => {
    withVault((root) => {
      saveVaultNote({ root, title: "Plan", content: "first" })
      const second = saveVaultNote({ root, title: "Plan", content: "second" })
      expect(second).toEqual({ ok: true, path: "melting-asphalt/Plan-2.md" })
      expect(readFileSync(join(root, "melting-asphalt", "Plan.md"), "utf8")).toContain("first")
      expect(readFileSync(join(root, "melting-asphalt", "Plan-2.md"), "utf8")).toContain("second")
    })
  })

  test("cannot escape the writable directory through the title", () => {
    withVault((root) => {
      const result = saveVaultNote({ root, title: "../../outside", content: "nope" })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.path.startsWith("melting-asphalt/")).toBe(true)
      expect(result.path.includes("..")).toBe(false)
      expect(existsSync(join(root, "outside.md"))).toBe(false)
    })
  })

  test("reports a missing vault root as an error", () => {
    const result = saveVaultNote({ root: join(tmpdir(), "vault-note-missing-root"), title: "x", content: "y" })
    expect(result.ok).toBe(false)
  })
})
