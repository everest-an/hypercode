import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"

export const VAULT_WRITABLE_DIR = "melting-asphalt"

/** Obsidian-compatible filename: strip characters invalid on Windows/macOS and note-name syntax. */
export function sanitizeNoteTitle(input: string) {
  const title = input
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\.{2,}/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim()
    .slice(0, 80)
    .trim()
  return title || "Note"
}

function yamlValue(value: string) {
  // JSON strings are valid YAML double-quoted scalars and escape newlines/quotes safely.
  return JSON.stringify(value.replace(/\s+/g, " ").trim())
}

export type SaveVaultNoteInput = {
  root: string
  title: string
  content: string
  /** Where the note came from: a URL, a file path, or "vault-task" for an answer saved from a task. */
  source?: string
  tags?: string[]
  /** YYYY-MM-DD; defaults to the local date. */
  date?: string
}

export type SaveVaultNoteResult =
  | { ok: true; path: string }
  | { ok: false; error: string }

function today() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, "0")
  const day = String(now.getDate()).padStart(2, "0")
  return `${now.getFullYear()}-${month}-${day}`
}

function uniqueTarget(dir: string, title: string) {
  let candidate = join(dir, `${title}.md`)
  let index = 2
  while (existsSync(candidate)) {
    candidate = join(dir, `${title}-${index}.md`)
    index += 1
  }
  return candidate
}

export function saveVaultNote(input: SaveVaultNoteInput): SaveVaultNoteResult {
  try {
    if (!isAbsolute(input.root)) throw new Error("Vault root must be an absolute path")
    if (!existsSync(input.root) || !statSync(input.root).isDirectory()) {
      throw new Error("Vault root is not an existing directory")
    }
    const title = sanitizeNoteTitle(input.title)
    const dir = resolve(input.root, VAULT_WRITABLE_DIR)
    mkdirSync(dir, { recursive: true })
    const target = uniqueTarget(dir, title)
    const rel = relative(resolve(dir), target)
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Refusing to write outside melting-asphalt/")

    const lines = ["---", `date: ${input.date ?? today()}`]
    if (input.source?.trim()) lines.push(`source: ${yamlValue(input.source)}`)
    const tags = input.tags?.map((tag) => tag.trim()).filter(Boolean) ?? []
    if (tags.length > 0) lines.push(`tags: [${tags.map(yamlValue).join(", ")}]`)
    lines.push("---", "", `# ${title}`, "", input.content.trim(), "")
    writeFileSync(target, lines.join("\n"), "utf8")
    return { ok: true, path: join(VAULT_WRITABLE_DIR, relative(dir, target)).replace(/\\/g, "/") }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
