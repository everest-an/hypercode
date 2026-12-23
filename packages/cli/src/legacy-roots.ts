import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

// HyperCode 0.1.x stored its database, auth.json and config under ~/.local/share/hypercode and
// ~/.config/hypercode. The migrated upstream runtime roots the same files at "opencode".
// Copy existing legacy data once, merging the old SQLite history into an existing database rather
// than replacing it, so old sessions and credentials keep working on macOS, Windows and Linux.

const CURRENT_APP = "opencode"
const LEGACY_APP = "hypercode"
const MARKER = ".hypercode-migrated"
const LEGACY_TABLES = ["project", "session", "message", "part", "todo", "session_share"] as const

function baseRoots() {
  const home = process.env.OPENCODE_TEST_HOME ?? os.homedir()
  return {
    data: process.env.XDG_DATA_HOME || path.join(home, ".local", "share"),
    config: process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
    state: process.env.XDG_STATE_HOME || path.join(home, ".local", "state"),
  }
}

function copyMissing(source: string, target: string) {
  const stat = fs.statSync(source)
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true })
    for (const entry of fs.readdirSync(source)) copyMissing(path.join(source, entry), path.join(target, entry))
    return
  }
  if (fs.existsSync(target)) return
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(source, target)
}

function mergeAuth(source: string, target: string) {
  if (!fs.existsSync(source)) return
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(source, target)
    return
  }
  try {
    const current = JSON.parse(fs.readFileSync(target, "utf8"))
    const legacy = JSON.parse(fs.readFileSync(source, "utf8"))
    if (!current || typeof current !== "object" || Array.isArray(current)) return
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return
    let changed = false
    for (const [key, value] of Object.entries(legacy)) {
      if (key in current) continue
      current[key] = value
      changed = true
    }
    if (changed) fs.writeFileSync(target, JSON.stringify(current, null, 2) + "\n", { mode: 0o600 })
  } catch {
    // Unreadable auth stores are left alone; provider auth can be reconnected in the UI.
  }
}

function backupDatabase(dir: string, name: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = path.join(dir, name + suffix)
    if (!fs.existsSync(file)) continue
    const backup = path.join(dir, `${name}.v2-backup${suffix}`)
    if (fs.existsSync(backup)) fs.rmSync(backup, { force: true })
    fs.renameSync(file, backup)
  }
}

function tableExists(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

function columns(db: DatabaseSync, schema: string, table: string) {
  return (db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

function copyLegacyTables(target: string, source: string) {
  const db = new DatabaseSync(target)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec(`ATTACH DATABASE '${source.replaceAll("'", "''")}' AS legacy`)
    try {
      for (const table of LEGACY_TABLES) {
        if (!tableExists(db, table)) continue
        if (
          !db.prepare("SELECT 1 FROM legacy.sqlite_master WHERE type='table' AND name=?").get(table)
        )
          continue
        const main = columns(db, "main", table)
        const old = new Set(columns(db, "legacy", table))
        const shared = main.filter((column) => old.has(column))
        if (!shared.length) continue
        const list = shared.map((column) => `"${column}"`).join(", ")
        db.exec(`INSERT OR IGNORE INTO main."${table}" (${list}) SELECT ${list} FROM legacy."${table}"`)
      }
    } finally {
      db.exec("DETACH DATABASE legacy")
    }
    if (tableExists(db, "kv")) {
      const now = Date.now()
      db.prepare(
        `INSERT INTO kv (key, value, time_created, time_updated) VALUES ('migration.v1-v2', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, time_updated = excluded.time_updated`,
      ).run('{"phase":"sessions"}', now, now)
    }
  } finally {
    db.close()
  }
}

function migrateData(legacy: string, current: string) {
  if (!fs.existsSync(legacy)) return
  fs.mkdirSync(current, { recursive: true })
  const legacyDb = path.join(legacy, "opencode.db")
  const currentDb = path.join(current, "opencode.db")
  if (fs.existsSync(legacyDb)) {
    if (!fs.existsSync(currentDb)) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const source = legacyDb + suffix
        if (fs.existsSync(source)) fs.copyFileSync(source, currentDb + suffix)
      }
    } else {
      const db = new DatabaseSync(currentDb)
      let hasLegacyTables = false
      try {
        db.exec("PRAGMA busy_timeout = 5000")
        hasLegacyTables = tableExists(db, "session") && tableExists(db, "message") && tableExists(db, "part")
        if (hasLegacyTables) {
          const state = db.prepare("SELECT value FROM kv WHERE key='migration.v1-v2'").get() as
            | { value: string }
            | undefined
          // Reuse the upstream V1 -> V2 transformer for the merged rows when its state machine is present.
          hasLegacyTables = !!state
        }
      } finally {
        db.close()
      }
      if (hasLegacyTables) {
        copyLegacyTables(currentDb, legacyDb)
      } else {
        // A fresh V2-only database cannot receive V1 rows; keep it as a backup and open the legacy database.
        backupDatabase(current, "opencode.db")
        for (const suffix of ["", "-wal", "-shm"]) {
          const source = legacyDb + suffix
          if (fs.existsSync(source)) fs.copyFileSync(source, currentDb + suffix)
        }
      }
    }
  }
  for (const entry of fs.readdirSync(legacy)) {
    if (entry === "opencode.db" || entry === "opencode.db-wal" || entry === "opencode.db-shm") continue
    if (entry === "auth.json") continue
    copyMissing(path.join(legacy, entry), path.join(current, entry))
  }
  mergeAuth(path.join(legacy, "auth.json"), path.join(current, "auth.json"))
}

export function migrateLegacyHypercodeRoots() {
  const roots = baseRoots()
  for (const kind of ["data", "config", "state"] as const) {
    const current = path.join(roots[kind], CURRENT_APP)
    const legacy = path.join(roots[kind], LEGACY_APP)
    const marker = path.join(current, MARKER)
    if (fs.existsSync(marker) || !fs.existsSync(legacy)) continue
    try {
      if (kind === "data") migrateData(legacy, current)
      else {
        fs.mkdirSync(current, { recursive: true })
        for (const entry of fs.readdirSync(legacy)) {
          copyMissing(path.join(legacy, entry), path.join(current, entry))
        }
      }
      fs.writeFileSync(marker, new Date().toISOString() + "\n")
    } catch (error) {
      console.warn(`[hypercode] legacy ${kind} migration skipped`, error)
    }
  }
}
