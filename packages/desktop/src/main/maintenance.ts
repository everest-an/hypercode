import { existsSync, statfsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { getLogger } from "./logging"

const MAX_DB_BYTES = 2.5 * 1024 * 1024 * 1024
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Keep the local engine database from growing without bound. The event table
 * records every streamed update; on a long-running install it reached 5.6 GB
 * and the sidecar eventually hit disk I/O errors and OOM. Run before the
 * sidecar opens the database, only when it is large enough to be worth the
 * vacuum. Messages and parts are preserved; old session event history is not.
 */
export function maintainDatabase() {
  const logger = getLogger()
  try {
    const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
    const dir = join(dataHome, "hypercode")
    const dbPath = join(dir, "opencode.db")
    if (!existsSync(dbPath)) return

    const before = statSync(dbPath).size
    if (before < MAX_DB_BYTES) return

    const fs = statfsSync(dir)
    const free = Number(fs.bsize) * Number(fs.bavail)
    if (free < before * 1.25) {
      logger.warn("database maintenance skipped; not enough free space", { before, free })
      return
    }

    const db = new DatabaseSync(dbPath)
    try {
      db.exec("PRAGMA busy_timeout=5000")
      db.exec("PRAGMA journal_mode=DELETE")
      const cutoff = Date.now() - RETENTION_MS
      const deleted = db
        .prepare(
          "DELETE FROM event WHERE aggregate_id IN (SELECT id FROM session WHERE time_updated < ?)",
        )
        .run(cutoff)
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      db.exec("VACUUM")
      db.exec("PRAGMA journal_mode=WAL")
      logger.log("database maintenance completed", {
        before,
        after: statSync(dbPath).size,
        deleted: Number(deleted.changes),
      })
    } finally {
      db.close()
    }
  } catch (error) {
    logger.warn("database maintenance failed", error)
  }
}
