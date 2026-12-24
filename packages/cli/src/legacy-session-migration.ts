import type { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"

const MARKER = ".legacy-opencode-sessions-migrated"
const LOCK = ".legacy-opencode-sessions.lock"
const AUTH_FILES = ["auth.json", "mcp-auth.json"]
const SKIP_TABLES = new Set(["migration", "__drizzle_migrations"])
const V1_TABLES = new Set(["session", "message", "part"])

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
        if (table.startsWith("sqlite_") || SKIP_TABLES.has(table)) continue
        if (!baseTables.has(table)) {
          if (!V1_TABLES.has(table)) continue
          const definition = base
            .query("SELECT sql FROM incoming.sqlite_master WHERE type = 'table' AND name = ?")
            .get(table) as { sql?: string } | null
          if (!definition?.sql) continue
          base.exec(definition.sql.replace(/^CREATE\s+TABLE\s+/i, "CREATE TABLE IF NOT EXISTS "))
          baseTables.add(table)
        }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function mergeMissing(target: Record<string, unknown>, source: Record<string, unknown>) {
  let changed = false
  for (const [key, value] of Object.entries(source)) {
    const current = target[key]
    if (current === undefined || current === null) {
      target[key] = value
      changed = true
      continue
    }
    if (isRecord(current) && isRecord(value) && mergeMissing(current, value)) changed = true
  }
  return changed
}

function mergeAuthFiles(legacyDir: string, targetDir: string, names: readonly string[]) {
  for (const name of names) {
    const source = path.join(legacyDir, name)
    const target = path.join(targetDir, name)
    if (!fs.existsSync(source)) continue
    if (!fs.existsSync(target)) {
      fs.copyFileSync(source, target)
      try {
        fs.chmodSync(target, 0o600)
      } catch {}
      continue
    }
    try {
      const existing = JSON.parse(fs.readFileSync(target, "utf8")) as unknown
      const legacy = JSON.parse(fs.readFileSync(source, "utf8")) as unknown
      if (!isRecord(existing) || !isRecord(legacy)) continue
      if (!mergeMissing(existing, legacy)) continue
      const temp = `${target}.legacy-merge`
      fs.writeFileSync(temp, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 })
      fs.renameSync(temp, target)
    } catch {
      // A malformed or unreadable auth file must not stop startup; leave both files untouched.
    }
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

type Marker = {
  version?: number
  pid?: number
  legacyMtimeMs?: number
  legacySize?: number
  walMtimeMs?: number
  walSize?: number
}

function readJson(file: string): Marker | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Marker
  } catch {
    return undefined
  }
}

function legacyStamp(database: string) {
  const stamp = { legacyMtimeMs: 0, legacySize: 0, walMtimeMs: 0, walSize: 0 }
  try {
    const main = fs.statSync(database)
    stamp.legacyMtimeMs = main.mtimeMs
    stamp.legacySize = main.size
  } catch {}
  try {
    const wal = fs.statSync(`${database}-wal`)
    stamp.walMtimeMs = wal.mtimeMs
    stamp.walSize = wal.size
  } catch {}
  return stamp
}

function writeMarker(file: string, database: string) {
  fs.writeFileSync(file, JSON.stringify({ version: 2, ...legacyStamp(database), migratedAt: Date.now() }))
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
    // Credentials can be merged on every start: it is idempotent and recovers tokens that an older
    // build failed to copy before its marker skipped the rest of the migration.
    mergeAuthFiles(legacyDir, targetDir, AUTH_FILES)
    if (!fs.existsSync(legacyDatabase)) return { status: "skipped", reason: "no-legacy" }
    const recorded = readJson(marker)
    const stamp = legacyStamp(legacyDatabase)
    const unchanged =
      recorded?.legacyMtimeMs === stamp.legacyMtimeMs &&
      recorded?.legacySize === stamp.legacySize &&
      recorded?.walMtimeMs === stamp.walMtimeMs &&
      recorded?.walSize === stamp.walSize
    if ((recorded?.version ?? 0) >= 2 && unchanged && fs.existsSync(databasePath))
      return { status: "skipped", reason: "already-migrated" }

    if (!fs.existsSync(databasePath)) {
      const temp = `${databasePath}.legacy-migrate`
      try {
        await snapshotDatabase(legacyDatabase, temp)
        await moveFile(temp, databasePath)
      } finally {
        fs.rmSync(temp, { force: true })
      }
      writeMarker(marker, legacyDatabase)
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
        writeMarker(marker, legacyDatabase)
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
      writeMarker(marker, legacyDatabase)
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
