import path from "node:path"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import type { DatabaseMigration } from "../migration.js"
import { importLegacyCredentials } from "./20260805200742_import_legacy_credentials.js"

// 0.2.7's one-click pairing wrote its key only to auth.json. A second recovery pass imports a
// trust3 credential that has no row yet, while still refusing to replace an existing credential.
const migration: DatabaseMigration.Imperative = {
  id: "20261224120000_import_legacy_credentials_recovery_auth_sync",
  up(tx) {
    return Effect.gen(function* () {
      const global = yield* Global.Service
      return yield* importLegacyCredentials(tx, path.join(global.data, "auth.json"))
    })
  },
}

export default migration
