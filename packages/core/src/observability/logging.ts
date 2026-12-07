import { Formatter, Logger, type LogLevel } from "effect"
import fs from "fs"
import path from "path"
import { Global } from "../global"
import { runID } from "./shared"

const LOG_FILE = "opencode.log"
const LOG_MAX_BYTES = 20 * 1024 * 1024
const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function formatter(id: string = runID) {
  return Logger.map(Logger.formatStructured, (output) => {
    const messages = Array.isArray(output.message) ? output.message : [output.message]
    return [
      ["timestamp", output.timestamp],
      ["level", output.level],
      ["run", id],
      ...messages.flatMap((value) => (plain(value) ? flatten(value) : [["message", value] as const])),
      ...(output.cause === undefined ? [] : [["cause", output.cause] as const]),
      ...flatten(output.spans),
      ...flatten(output.annotations),
    ]
      .map(([key, value]) => `${key}=${format(value)}`)
      .join(" ")
  })
}

function flatten(
  input: Record<string, unknown>,
  prefix = "",
  seen = new WeakSet<object>(),
): Array<readonly [string, unknown]> {
  if (seen.has(input)) return [[prefix, "[Circular]"]]
  seen.add(input)
  const entries = Object.entries(input)
  if (entries.length === 0 && prefix) return [[prefix, input]]
  return entries.flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return plain(value) ? flatten(value, path, seen) : [[path, value] as const]
  })
}

function plain(input: unknown): input is Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false
  const prototype = Object.getPrototypeOf(input)
  return prototype === Object.prototype || prototype === null
}

function format(input: unknown) {
  const value = typeof input === "string" ? input : Formatter.format(input)
  return /^[^\s="\\]+$/.test(value) ? value : JSON.stringify(value)
}

export function fileLogger(file = defaultLogFile(), id: string = runID) {
  // Do not set batchWindow to 0; it causes high idle CPU usage.
  return Logger.toFile(formatter(id), file, { flag: "a" })
}

function defaultLogFile() {
  const dir = Global.Path.log
  const file = path.join(dir, LOG_FILE)
  rotateLog(dir, file)
  return file
}

function rotateLog(dir: string, file: string) {
  try {
    if (fs.statSync(file).size >= LOG_MAX_BYTES) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-")
      fs.renameSync(file, `${file}.${stamp}`)
    }
  } catch {
    // A concurrent CLI may still hold the file. The next process gets a chance.
  }

  try {
    const cutoff = Date.now() - LOG_MAX_AGE_MS
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith(`${LOG_FILE}.`)) continue
      const target = path.join(dir, entry)
      try {
        if (fs.statSync(target).mtimeMs < cutoff) fs.rmSync(target, { force: true })
      } catch {}
    }
  } catch {}
}

const stderrLogger = Logger.make((options) => process.stderr.write(formatter().log(options) + "\n"))

export function minimumLogLevel() {
  const value = process.env.OPENCODE_LOG_LEVEL?.toUpperCase()
  const levels = {
    DEBUG: "Debug",
    INFO: "Info",
    WARN: "Warn",
    ERROR: "Error",
  } as const satisfies Record<string, LogLevel.LogLevel>
  return value && value in levels ? levels[value as keyof typeof levels] : levels.INFO
}

export function loggers() {
  return process.env.OPENCODE_PRINT_LOGS === "1" ? [fileLogger(), stderrLogger] : [fileLogger()]
}

export * as Logging from "./logging"
