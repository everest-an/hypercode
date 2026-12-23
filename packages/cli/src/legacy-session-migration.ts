import type { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"

const MARKER = ".legacy-opencode-sessions-migrated"
const AUTH_FILES = ["auth.json", "mcp-auth.json"]
const SKIP_TABLES = new Set(["migration", "__drizzle_migrations"])

export type LegacySessionMigrationResult =
  | { readonly status: "skipped"; readonly reason: "no-legacy" | "already-migrated" | "unsupported-runtime" }
  | { readonly status: "moved" }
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

function moveFile(source: string, target: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.renameSync(source, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
    fs.copyFileSync(source, target)
    fs.unlinkSync(source)
  }
}

function moveSqliteFiles(source: string, target: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const from = `${source}${suffix}`
    if (!fs.existsSync(from)) continue
    moveFile(from, `${target}${suffix}`)
  }
}

function readMarker(file: string): { legacyMtimeMs?: number } | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as { legacyMtimeMs?: number }
  } catch {
    return undefined
  }
}

function writeMarker(file: string, legacyMtimeMs: number | undefined) {
  fs.writeFileSync(file, JSON.stringify({ version: 1, legacyMtimeMs, migratedAt: Date.now() }))
}

/**
 * Imports sessions written by the previous opencode data directory into the HyperCode directory.
 * When there is no target database the legacy file is moved whole; when both exist the files are
 * merged row by row, using the database with the newer schema as the base.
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

  const marker = path.join(targetDir, MARKER)
  const legacyMtimeMs = fs.statSync(legacyDatabase).mtimeMs
  const recorded = readMarker(marker)
  if (recorded && (recorded.legacyMtimeMs === undefined || recorded.legacyMtimeMs >= legacyMtimeMs)) {
    return { status: "skipped", reason: "already-migrated" }
  }

  fs.mkdirSync(targetDir, { recursive: true })
  copyMissingFiles(legacyDir, targetDir, AUTH_FILES)

  if (!fs.existsSync(databasePath)) {
    moveSqliteFiles(legacyDatabase, databasePath)
    writeMarker(marker, legacyMtimeMs)
    return { status: "moved" }
  }

  let baseIsTarget = true
  try {
    const { Database } = await import("bun:sqlite")
    const target = new Database(databasePath)
    const legacy = new Database(legacyDatabase)
    try {
      baseIsTarget = schemaVersion(target) >= schemaVersion(legacy)
      const base = baseIsTarget ? target : legacy
      mergeInto(base, baseIsTarget ? legacyDatabase : databasePath)
      base.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      target.close()
      legacy.close()
    }

    if (!baseIsTarget) {
      const backup = `${databasePath}.before-legacy-merge`
      for (const suffix of ["", "-wal", "-shm"]) {
        if (fs.existsSync(`${databasePath}${suffix}`)) moveFile(`${databasePath}${suffix}`, `${backup}${suffix}`)
      }
      moveSqliteFiles(legacyDatabase, databasePath)
    }

    writeMarker(marker, legacyMtimeMs)
    return { status: "merged", base: baseIsTarget ? "target" : "legacy" }
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : String(error) }
  }
}
