import { app } from "electron"

type Channel = "local" | "dev" | "beta" | "prod"

const raw = import.meta.env.OPENCODE_CHANNEL

export const CHANNEL: Channel = raw === "local" || raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const VERSION = app.isPackaged ? app.getVersion() : (process.env.OPENCODE_VERSION ?? app.getVersion())

const appNames: Record<string, string> = {
  dev: "HyperCode Dev",
  beta: "HyperCode Beta",
  prod: "HyperCode",
}

const appIDs: Record<string, string> = {
  dev: "ai.awareliquid.hypercode.dev",
  beta: "ai.awareliquid.hypercode.beta",
  prod: "ai.awareliquid.hypercode",
}

// Local renderer/server mode keeps the dev application identity.
export const APP_NAME = app.isPackaged ? appNames[CHANNEL] : "HyperCode Dev"

export const APP_ID = app.isPackaged ? appIDs[CHANNEL] : "ai.awareliquid.hypercode.dev"
