import path from "node:path"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import type { DatabaseMigration } from "../migration.js"
import { importLegacyCredentials } from "./20260805200742_import_legacy_credentials.js"

const migration: DatabaseMigration.Imperative = {
  id: "20261224000000_import_legacy_credentials_recovery",
  up(tx) {
    return Effect.gen(function* () {
      const global = yield* Global.Service
      return yield* importLegacyCredentials(tx, path.join(global.data, "auth.json"))
    })
  },
}

export default migration
