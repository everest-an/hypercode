import type { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"

const MARKER = ".legacy-opencode-sessions-migrated"
const LOCK = ".legacy-opencode-sessions.lock"
const AUTH_FILES = ["auth.json", "mcp-auth.json"]
const SKIP_TABLES = new Set(["migration", "__drizzle_migrations"])

export type LegacySessionMigrationResult =
  | { readonly status: "skipped"; readonly reason: "no-legacy" | "already-migrated" | "unsupported-runtime" }
  | { readonly status: "copied" }
  | { readonly status: "merged"; readonly base: "target" | "legacy" }
  | { readonly status: "failed"; readonly error: string }

function quote(identifier: string) {
  return `"${identifier.replaceAll('"', '""')}"`
}

function schemaVersion(db: Database) {
  try {
    return (db.query("SELECT COALESCE(MAX(id), '') AS version FROM migration").get() as { version: string }).version
  } catch {
    return ""
  }
}

function tables(db: Database, schema: "main" | "incoming") {
  return (
    db.query(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
  ).map((row) => row.name)
}

function columns(db: Database, schema: "main" | "incoming", table: string) {
  return (db.query(`PRAGMA ${schema}.table_info(${quote(table)})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  )
}

function mergeInto(base: Database, incomingPath: string) {
  base.exec("PRAGMA busy_timeout = 30000")
  base.exec("PRAGMA foreign_keys = OFF")
  base.query("ATTACH DATABASE ? AS incoming").run(incomingPath)
  try {
    const incomingTables = tables(base, "incoming")
    const baseTables = new Set(tables(base, "main"))
    base.exec("BEGIN IMMEDIATE")
    try {
      for (const table of incomingTables) {
        if (table.startsWith("sqlite_") || SKIP_TABLES.has(table) || !baseTables.has(table)) continue
        const incomingColumns = new Set(columns(base, "incoming", table))
        const shared = columns(base, "main", table).filter((column) => incomingColumns.has(column))
        if (shared.length === 0) continue
        const list = shared.map(quote).join(", ")
        base.run(`INSERT OR IGNORE INTO main.${quote(table)} (${list}) SELECT ${list} FROM incoming.${quote(table)}`)
      }
      if (baseTables.has("event_sequence") && incomingTables.includes("event_sequence")) {
        base.run(`
          UPDATE main.event_sequence
          SET seq = MAX(
            seq,
            COALESCE((SELECT seq FROM incoming.event_sequence WHERE aggregate_id = main.event_sequence.aggregate_id), seq)
          )
        `)
      }
      base.exec("COMMIT")
    } catch (error) {
      base.exec("ROLLBACK")
      throw error
    }
  } finally {
    base.exec("DETACH DATABASE incoming")
  }
}

function copyMissingFiles(legacyDir: string, targetDir: string, names: readonly string[]) {
  for (const name of names) {
    const source = path.join(legacyDir, name)
    const target = path.join(targetDir, name)
    if (!fs.existsSync(source) || fs.existsSync(target)) continue
    fs.copyFileSync(source, target)
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function moveFile(source: string, target: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EXDEV") {
        fs.copyFileSync(source, target)
        fs.unlinkSync(source)
        return
      }
      if ((code === "EBUSY" || code === "EPERM") && attempt < 20) {
        await sleep(250)
        continue
      }
      throw error
    }
  }
}

async function snapshotDatabase(source: string, target: string) {
  const { Database } = await import("bun:sqlite")
  fs.rmSync(target, { force: true })
  fs.rmSync(`${target}-wal`, { force: true })
  fs.rmSync(`${target}-shm`, { force: true })
  const db = new Database(source, { readonly: true })
  try {
    db.exec("PRAGMA busy_timeout = 30000")
    db.query("VACUUM INTO ?").run(target)
  } finally {
    db.close()
  }
}

function readJson(file: string): { legacyMtimeMs?: number; pid?: number } | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as { legacyMtimeMs?: number; pid?: number }
  } catch {
    return undefined
  }
}

function writeMarker(file: string) {
  fs.writeFileSync(file, JSON.stringify({ version: 1, migratedAt: Date.now() }))
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function acquireLock(file: string) {
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx")
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
      fs.closeSync(fd)
      return () => {
        try {
          fs.unlinkSync(file)
        } catch {}
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const lock = readJson(file)
      const stale =
        (lock?.pid !== undefined && !alive(lock.pid)) ||
        (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs > 30 * 60 * 1000)
      if (stale) {
        try {
          fs.unlinkSync(file)
        } catch {}
        continue
      }
      await sleep(500)
    }
  }
}

/**
 * Imports sessions written by the previous opencode data directory into the HyperCode directory.
 * The legacy directory is never modified or moved, so another app sharing it keeps its data.
 * A cross-process lock keeps concurrent service starts from opening or replacing databases while
 * a merge runs; the merge itself is idempotent.
 */
export async function migrateLegacySessions(input: {
  readonly dataDir: string
  readonly databasePath?: string
  readonly legacyDataDir?: string
}): Promise<LegacySessionMigrationResult> {
  const targetDir = input.dataDir
  const legacyDir = input.legacyDataDir ?? path.join(path.dirname(targetDir), "opencode")
  const databasePath = input.databasePath ?? path.join(targetDir, "opencode.db")
  const legacyDatabase = path.join(legacyDir, path.basename(databasePath))
  if (!fs.existsSync(legacyDatabase)) return { status: "skipped", reason: "no-legacy" }
  if (!process.versions.bun) return { status: "skipped", reason: "unsupported-runtime" }

  let release: (() => void) | undefined
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    release = await acquireLock(path.join(targetDir, LOCK))
    const marker = path.join(targetDir, MARKER)
    if (readJson(marker)) return { status: "skipped", reason: "already-migrated" }
    if (!fs.existsSync(legacyDatabase)) return { status: "skipped", reason: "no-legacy" }

    copyMissingFiles(legacyDir, targetDir, AUTH_FILES)

    if (!fs.existsSync(databasePath)) {
      const temp = `${databasePath}.legacy-migrate`
      try {
        await snapshotDatabase(legacyDatabase, temp)
        await moveFile(temp, databasePath)
      } finally {
        fs.rmSync(temp, { force: true })
      }
      writeMarker(marker)
      return { status: "copied" }
    }

    const temp = `${databasePath}.legacy-migrate`
    try {
      const { Database } = await import("bun:sqlite")
      const target = new Database(databasePath)
      const legacy = new Database(legacyDatabase, { readonly: true })
      let baseIsTarget = true
      try {
        baseIsTarget = schemaVersion(target) >= schemaVersion(legacy)
      } finally {
        target.close()
        legacy.close()
      }

      if (baseIsTarget) {
        const writable = new Database(databasePath)
        try {
          mergeInto(writable, legacyDatabase)
          writable.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        } finally {
          writable.close()
        }
        writeMarker(marker)
        return { status: "merged", base: "target" }
      }

      await snapshotDatabase(legacyDatabase, temp)
      const merged = new Database(temp)
      try {
        mergeInto(merged, databasePath)
        merged.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      } finally {
        merged.close()
      }
      const backup = `${databasePath}.before-legacy-merge`
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.rmSync(`${backup}${suffix}`, { force: true })
        if (fs.existsSync(`${databasePath}${suffix}`)) await moveFile(`${databasePath}${suffix}`, `${backup}${suffix}`)
      }
      await moveFile(temp, databasePath)
      writeMarker(marker)
      return { status: "merged", base: "legacy" }
    } finally {
      fs.rmSync(temp, { force: true })
      fs.rmSync(`${temp}-wal`, { force: true })
      fs.rmSync(`${temp}-shm`, { force: true })
    }
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : String(error) }
  } finally {
    release?.()
  }
}
