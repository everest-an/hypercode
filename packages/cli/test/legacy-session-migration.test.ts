import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { migrateLegacySessions } from "../src/legacy-session-migration"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "hypercode-legacy-sessions-"))
  const target = path.join(root, "hypercode")
  const legacy = path.join(root, "opencode")
  mkdirSync(target, { recursive: true })
  mkdirSync(legacy, { recursive: true })
  return { target, legacy, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function createDb(file: string, options: { version: string; session: string; extra?: string }) {
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new Database(file)
  db.run("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
  db.run("INSERT INTO migration VALUES (?, 0)", [options.version])
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT)")
  db.run("INSERT INTO session_v2 VALUES (?, ?)", [options.session, options.session])
  if (options.extra) db.run(options.extra)
  db.close()
}

function sessionIds(file: string) {
  const db = new Database(file, { readonly: true })
  const ids = (db.query("SELECT id FROM session_v2 ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id)
  db.close()
  return ids
}

describe("legacy session migration", () => {
  test("copies the legacy database when the target has none and leaves the legacy file in place", async () => {
    const root = fixture()
    try {
      createDb(path.join(root.legacy, "opencode.db"), {
        version: "20261201000000_legacy",
        session: "ses_legacy",
      })
      writeFileSync(path.join(root.legacy, "auth.json"), '{"trust3":{"type":"api","key":"k"}}')
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "copied" })
      expect(sessionIds(path.join(root.target, "opencode.db"))).toEqual(["ses_legacy"])
      expect(sessionIds(path.join(root.legacy, "opencode.db"))).toEqual(["ses_legacy"])
      expect(readFileSync(path.join(root.target, "auth.json"), "utf8")).toContain("trust3")
      expect(existsSync(path.join(root.target, ".legacy-opencode-sessions-migrated"))).toBe(true)
    } finally {
      root.cleanup()
    }
  })

  test("merges sessions into the target when the target has the newer schema", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261223000000_new", session: "ses_target" })
      createDb(legacyFile, { version: "20261101000000_old", session: "ses_legacy" })
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "target" })
      expect(sessionIds(targetFile)).toEqual(["ses_legacy", "ses_target"])
      expect(existsSync(legacyFile)).toBe(true)
    } finally {
      root.cleanup()
    }
  })

  test("merges into the legacy database when it has the newer schema and swaps it into place", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261101000000_old", session: "ses_target" })
      createDb(legacyFile, {
        version: "20261223000000_new",
        session: "ses_legacy",
        extra: "CREATE TABLE session_part (id TEXT PRIMARY KEY)",
      })
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "legacy" })
      expect(sessionIds(targetFile)).toEqual(["ses_legacy", "ses_target"])
      expect(sessionIds(legacyFile)).toEqual(["ses_legacy"])
      const db = new Database(targetFile, { readonly: true })
      expect(
        db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_part'").get(),
      ).toEqual({ name: "session_part" })
      db.close()
      expect(existsSync(`${targetFile}.before-legacy-merge`)).toBe(true)
    } finally {
      root.cleanup()
    }
  })

  test("serializes concurrent migrations so only one opens and merges the databases", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261223000000_new", session: "ses_target" })
      createDb(legacyFile, { version: "20261101000000_old", session: "ses_legacy" })
      const results = await Promise.all([
        migrateLegacySessions({ dataDir: root.target }),
        migrateLegacySessions({ dataDir: root.target }),
      ])
      expect(results.map((result) => result.status).sort()).toEqual(["merged", "skipped"])
      expect(sessionIds(targetFile)).toEqual(["ses_legacy", "ses_target"])
      expect(existsSync(path.join(root.target, ".legacy-opencode-sessions.lock"))).toBe(false)
    } finally {
      root.cleanup()
    }
  })

  test("does not re-merge an unchanged legacy database", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261223000000_new", session: "ses_target" })
      createDb(legacyFile, { version: "20261101000000_old", session: "ses_legacy" })
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "target" })
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({
        status: "skipped",
        reason: "already-migrated",
      })
    } finally {
      root.cleanup()
    }
  })

  test("merges legacy auth entries and re-runs a v1 migration when old sessions are missing", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261223000000_new", session: "ses_target" })
      createDb(legacyFile, { version: "20261101000000_old", session: "ses_legacy" })
      writeFileSync(path.join(root.target, "auth.json"), JSON.stringify({ openai: { type: "api", key: "new" } }))
      writeFileSync(
        path.join(root.legacy, "auth.json"),
        JSON.stringify({
          openai: { type: "api", key: "old" },
          deepseek: { type: "api", key: "legacy-deepseek" },
        }),
      )
      writeFileSync(path.join(root.target, ".legacy-opencode-sessions-migrated"), JSON.stringify({ version: 1 }))

      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "target" })
      expect(sessionIds(targetFile)).toEqual(["ses_legacy", "ses_target"])
      expect(JSON.parse(readFileSync(path.join(root.target, "auth.json"), "utf8"))).toEqual({
        openai: { type: "api", key: "new" },
        deepseek: { type: "api", key: "legacy-deepseek" },
      })
      expect(JSON.parse(readFileSync(path.join(root.target, ".legacy-opencode-sessions-migrated"), "utf8")).version).toBe(2)

      writeFileSync(
        path.join(root.legacy, "auth.json"),
        JSON.stringify({ anthropic: { type: "api", key: "legacy-anthropic" } }),
      )
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({
        status: "skipped",
        reason: "already-migrated",
      })
      expect(JSON.parse(readFileSync(path.join(root.target, "auth.json"), "utf8"))).toEqual({
        openai: { type: "api", key: "new" },
        deepseek: { type: "api", key: "legacy-deepseek" },
        anthropic: { type: "api", key: "legacy-anthropic" },
      })
    } finally {
      root.cleanup()
    }
  })

  test("re-merges when OpenCode later writes new sessions into the legacy database", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261223000000_new", session: "ses_target" })
      createDb(legacyFile, { version: "20261101000000_old", session: "ses_legacy" })
      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "target" })

      const legacy = new Database(legacyFile)
      legacy.run("INSERT INTO session_v2 VALUES (?, ?)", ["ses_opencode_new", "later OpenCode session"])
      legacy.close()

      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "target" })
      expect(sessionIds(targetFile)).toEqual(["ses_legacy", "ses_opencode_new", "ses_target"])
    } finally {
      root.cleanup()
    }
  })

  test("carries legacy v1 session tables into the current database for the v1 migrator", async () => {
    const root = fixture()
    try {
      const targetFile = path.join(root.target, "opencode.db")
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(targetFile, { version: "20261223000000_new", session: "ses_target" })
      mkdirSync(root.legacy, { recursive: true })
      const legacy = new Database(legacyFile)
      legacy.run("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
      legacy.run("INSERT INTO migration VALUES (?, 0)", ["20261101000000_old"])
      legacy.run("CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)")
      legacy.run("INSERT INTO session VALUES (?, ?)", ["ses_legacy_v1", "legacy"])
      legacy.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL)")
      legacy.run("INSERT INTO message VALUES (?, ?, ?)", ["msg_1", "ses_legacy_v1", "{}"])
      legacy.run("CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, data TEXT NOT NULL)")
      legacy.run("INSERT INTO part VALUES (?, ?, ?, ?)", ["prt_1", "msg_1", "ses_legacy_v1", "{}"])
      legacy.close()

      expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "merged", base: "target" })
      const target = new Database(targetFile, { readonly: true })
      expect(target.query("SELECT id FROM session").all()).toEqual([{ id: "ses_legacy_v1" }])
      expect(target.query("SELECT id FROM message").all()).toEqual([{ id: "msg_1" }])
      expect(target.query("SELECT id FROM part").all()).toEqual([{ id: "prt_1" }])
      expect(sessionIds(targetFile)).toEqual(["ses_target"])
      target.close()
    } finally {
      root.cleanup()
    }
  })

  test("copies a live WAL legacy database without renaming it while another connection holds it open", async () => {
    const root = fixture()
    try {
      const legacyFile = path.join(root.legacy, "opencode.db")
      createDb(legacyFile, { version: "20261201000000_legacy", session: "ses_legacy" })
      const holder = new Database(legacyFile)
      try {
        holder.exec("PRAGMA journal_mode=WAL")
        holder.run("INSERT INTO session_v2 VALUES (?, ?)", ["ses_live", "ses_live"])
        expect(await migrateLegacySessions({ dataDir: root.target })).toEqual({ status: "copied" })
        expect(sessionIds(path.join(root.target, "opencode.db"))).toEqual(["ses_legacy", "ses_live"])
        expect(sessionIds(legacyFile)).toEqual(["ses_legacy", "ses_live"])
      } finally {
        holder.close()
      }
    } finally {
      root.cleanup()
    }
  })
})
