export type AutoNodeType =
  | "project"
  | "note"
  | "code"
  | "symbol"
  | "tag"
  | "session"

export type AutoGraphNode = {
  id: string
  name: string
  type: AutoNodeType
  project: string
  path?: string
  detail?: string
  ghost?: boolean
  degree: number
}

export type AutoGraphLink = {
  source: string
  target: string
  kind: "contains" | "wiki" | "import" | "reference" | "symbol" | "tag" | "session"
}

export type AutoGraph = {
  nodes: AutoGraphNode[]
  links: AutoGraphLink[]
}

export type AutoProject = {
  id: string
  name: string
  directory: string
  files: { path: string; content: string }[]
  sessions: { id: string; title: string }[]
}

const NOTE_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"])

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".html",
  ".css",
  ".scss",
  ".sql",
  ".sh",
  ".vue",
  ".svelte",
])

const GENERIC_SYMBOLS = new Set(
  [
    "main",
    "index",
    "default",
    "constructor",
    "render",
    "init",
    "setup",
    "start",
    "stop",
    "run",
    "create",
    "update",
    "delete",
    "get",
    "set",
    "add",
    "remove",
    "read",
    "write",
    "app",
    "config",
    "loading",
    "error",
    "route",
    "router",
    "provider",
    "context",
    "state",
    "props",
    "styles",
    "style",
    "test",
    "tests",
    "json",
    "data",
    "string",
    "number",
    "boolean",
    "object",
    "true",
    "false",
    "null",
    "undefined",
    "any",
    "unknown",
    "void",
    "never",
  ].map((value) => value.toLowerCase()),
)

const WIKI_LINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g

const MD_LINK = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

const IMPORT_FROM = /^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/gm

const IMPORT_SIDE_EFFECT = /^\s*import\s+["']([^"']+)["']/gm

const REQUIRE_CALL = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g

function normalize(path: string) {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/")
}

function basename(path: string) {
  return normalize(path).split("/").at(-1) ?? path
}

export function isAutoVaultFile(path: string) {
  const name = basename(path).toLowerCase()

  if (/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|cargo\.lock|composer\.lock)$/i.test(name)) {
    return false
  }

  const ext = name.includes(".") ? `.${name.split(".").at(-1)}` : ""

  return NOTE_EXTENSIONS.has(ext) || CODE_EXTENSIONS.has(ext)
}

export function isNotePath(path: string) {
  const name = basename(path).toLowerCase()

  return [...NOTE_EXTENSIONS].some((extension) => name.endsWith(extension))
}

export function noteTitle(path: string) {
  return basename(path).replace(/\.(md|mdx|txt|rst|adoc)$/i, "")
}

function stripFences(text: string) {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ")
}

function extractWikiLinks(content: string) {
  const out: string[] = []
  const seen = new Set<string>()

  for (const match of stripFences(content).matchAll(WIKI_LINK)) {
    const target = match[1].trim()
    const key = target.toLowerCase()

    if (!target || seen.has(key)) continue
    seen.add(key)
    out.push(target)

    if (out.length >= 36) break
  }

  return out
}

function extractMarkdownLinks(content: string) {
  const out: string[] = []

  for (const match of stripFences(content).matchAll(MD_LINK)) {
    const target = match[1].trim().split("#")[0]

    if (!target || /^[a-z]+:/i.test(target) || target.startsWith("/")) continue
    out.push(target)

    if (out.length >= 24) break
  }

  return out
}

function extractTags(content: string) {
  const tags = new Set<string>()
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)

  if (frontmatter) {
    const inline = frontmatter[1].match(/^\s*tags\s*:\s*\[([^\]]*)\]/im)

    if (inline) {
      for (const raw of inline[1].split(",")) {
        const tag = raw.trim().replace(/^["']|["']$/g, "").replace(/^#/, "").toLowerCase()

        if (tag.length >= 2 && tag.length <= 32) tags.add(tag)
      }
    }
  }

  for (const match of stripFences(content).matchAll(/(^|[\s(])#([A-Za-z0-9_\-/\u4e00-\u9fff]{2,30})/g)) {
    const tag = match[2].replace(/\/+$/, "").toLowerCase()

    if (/^[0-9a-f]{3,8}$/.test(tag)) continue
    tags.add(tag)
  }

  return [...tags].slice(0, 16)
}

function parseImportSymbols(clause: string) {
  const symbols = new Set<string>()
  const braces = clause.match(/\{([^}]*)\}/)

  if (braces) {
    for (const part of braces[1].split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "")
      const name = cleaned.split(/\s+as\s+/)[0]?.trim()

      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) symbols.add(name)
    }
  }

  const namespace = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)

  if (namespace) symbols.add(namespace[1])
  const head = clause.split("{")[0].replace(/,/g, " ").trim()

  for (const raw of head.split(/\s+/)) {
    const name = raw.replace(/^type\s+/, "").trim()

    if (/^[A-Za-z_$][\w$]*$/.test(name) && name !== "type" && name !== "from") symbols.add(name)
  }

  return [...symbols]
}

function extractImports(content: string, ext: string) {
  const out: { source: string; symbols: string[] }[] = []

  if (![".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) return out

  for (const match of content.matchAll(IMPORT_FROM)) {
    out.push({ source: match[2], symbols: parseImportSymbols(match[1]) })
  }

  for (const match of content.matchAll(IMPORT_SIDE_EFFECT)) out.push({ source: match[1], symbols: [] })

  for (const match of content.matchAll(REQUIRE_CALL)) out.push({ source: match[1], symbols: [] })

  return out.slice(0, 32)
}

function extractSymbols(content: string, ext: string) {
  const symbols = new Set<string>()

  const add = (name: string | undefined) => {
    if (!name || name.length < 3 || name.length > 48) return

    if (GENERIC_SYMBOLS.has(name.toLowerCase())) return
    symbols.add(name)
  }

  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
    for (const match of content.matchAll(
      /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    )) {
      add(match[1])
    }

    for (const match of content.matchAll(/^(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Z][\w$]*)/gm)) add(match[1])
  } else if (ext === ".py") {
    for (const match of content.matchAll(/^(?:async\s+)?def\s+([A-Za-z_]\w*)|^class\s+([A-Za-z_]\w*)/gm)) add(match[1] ?? match[2])
  } else if (ext === ".go") {
    for (const match of content.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)|^type\s+([A-Z]\w*)/gm)) add(match[1] ?? match[2])
  } else if (ext === ".rs") {
    for (const match of content.matchAll(/^(?:pub(?:\([^)]*\))?\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/gm)) add(match[1])
  }

  return [...symbols].slice(0, 20)
}

function resolveRelative(fromPath: string, source: string, files: Map<string, string>) {
  if (!source.startsWith(".")) return undefined
  const parts = normalize(fromPath).split("/")
  parts.pop()

  for (const segment of normalize(source).split("/")) {
    if (segment === "..") parts.pop()
    else if (segment !== ".") parts.push(segment)
  }

  const base = parts.join("/")
  const candidates = [base]

  if (!base.split("/").at(-1)?.includes(".")) {
    for (const extension of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".mdx", ".py"]) {
      candidates.push(`${base}${extension}`, `${base}/index${extension}`)
    }
  }

  for (const candidate of candidates) {
    const found = files.get(candidate.toLowerCase())

    if (found) return found
  }

  return undefined
}

export function buildAutoVaultGraph(projects: AutoProject[]): AutoGraph {
  const nodes = new Map<string, AutoGraphNode>()
  const links: AutoGraphLink[] = []
  const linkKeys = new Set<string>()

  const addNode = (node: Omit<AutoGraphNode, "degree">) => {
    if (!nodes.has(node.id)) nodes.set(node.id, { ...node, degree: 0 })

    return nodes.get(node.id)!
  }

  const addLink = (source: string, target: string, kind: AutoGraphLink["kind"]) => {
    if (source === target || !source || !target) return
    const key = `${source}\u0000${kind}\u0000${target}`

    if (linkKeys.has(key)) return
    linkKeys.add(key)
    links.push({ source, target, kind })
    const a = nodes.get(source)
    const b = nodes.get(target)

    if (a) a.degree += 1

    if (b) b.degree += 1
  }

  const byBase = new Map<string, string[]>()
  const projectFileMaps = new Map<string, Map<string, string>>()

  for (const project of projects) {
    addNode({ id: project.id, name: project.name, type: "project", project: project.id })
    const fileMap = new Map<string, string>()
    projectFileMaps.set(project.id, fileMap)

    for (const file of project.files) {
      const rel = normalize(file.path)
      const ext = `.${basename(rel).toLowerCase().split(".").at(-1) ?? ""}`
      const isNote = NOTE_EXTENSIONS.has(ext)
      const id = `${project.id}:${rel}`
      fileMap.set(rel.toLowerCase(), id)
      addNode({
        id,
        name: isNote ? noteTitle(rel) : basename(rel),
        type: isNote ? "note" : "code",
        project: project.id,
        path: rel,
        detail: file.content.replace(/\s+/g, " ").trim().slice(0, 400),
      })
      addLink(project.id, id, "contains")
      const base = basename(rel).toLowerCase()
      const list = byBase.get(base) ?? []
      list.push(id)
      byBase.set(base, list)

      if (isNote) {
        const title = noteTitle(rel).toLowerCase()
        const titleList = byBase.get(title) ?? []

        if (!titleList.includes(id)) titleList.push(id)
        byBase.set(title, titleList)
      }
    }

    for (const session of project.sessions.slice(0, 16)) {
      const id = `${project.id}:session:${session.id}`
      addNode({
        id,
        name: session.title,
        type: "session",
        project: project.id,
        detail: session.title,
      })
      addLink(project.id, id, "session")
    }
  }

  const declared = new Map<string, Set<string>>()
  const imported = new Map<string, Set<string>>()

  for (const project of projects) {
    const fileMap = projectFileMaps.get(project.id)!

    for (const file of project.files) {
      const rel = normalize(file.path)
      const id = `${project.id}:${rel}`
      const ext = `.${basename(rel).toLowerCase().split(".").at(-1) ?? ""}`

      if (NOTE_EXTENSIONS.has(ext)) {
        for (const targetName of extractWikiLinks(file.content)) {
          const candidates = byBase.get(`${targetName.toLowerCase()}.md`) ?? byBase.get(targetName.toLowerCase()) ?? []
          const target = candidates.find((candidate) => candidate.startsWith(`${project.id}:`)) ?? candidates[0]

          if (target) addLink(id, target, "wiki")
          else if (nodes.size < 900) {
            const ghostId = `ghost:${targetName.toLowerCase()}`
            addNode({ id: ghostId, name: targetName, type: "note", project: project.id, ghost: true })
            addLink(id, ghostId, "wiki")
          }
        }

        for (const target of extractMarkdownLinks(file.content)) {
          const resolved = resolveRelative(rel, target, fileMap)

          if (resolved) addLink(id, resolved, "reference")
          else {
            const candidates = byBase.get(basename(target).toLowerCase()) ?? []
            const other = candidates.find((candidate) => candidate !== id)

            if (other) addLink(id, other, "reference")
          }
        }

        for (const tag of extractTags(file.content)) {
          const tagId = `tag:${tag}`
          addNode({ id: tagId, name: `#${tag}`, type: "tag", project: project.id })
          addLink(id, tagId, "tag")
        }
      } else {
        for (const entry of extractImports(file.content, ext)) {
          const resolved = resolveRelative(rel, entry.source, fileMap)

          if (resolved) addLink(id, resolved, "import")

          for (const symbol of entry.symbols) {
            const set = imported.get(symbol) ?? new Set<string>()
            set.add(id)
            imported.set(symbol, set)
          }
        }

        for (const symbol of extractSymbols(file.content, ext)) {
          const set = declared.get(symbol) ?? new Set<string>()
          set.add(id)
          declared.set(symbol, set)
        }
      }
    }
  }

  const symbolEntries = [...new Set([...declared.keys(), ...imported.keys()])]
    .flatMap((name) => {
      const declaredFiles = declared.get(name) ?? new Set<string>()
      const importedFiles = imported.get(name) ?? new Set<string>()

      if (declaredFiles.size === 0 || (importedFiles.size === 0 && declaredFiles.size <= 1)) return []

      return [{ name, declared: declaredFiles, imported: importedFiles }]
    })
    .sort(
      (a, b) =>
        b.declared.size * 2 + b.imported.size - (a.declared.size * 2 + a.imported.size) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, 120)

  for (const entry of symbolEntries) {
    if (!/^[A-Za-z_$][\w$]*$/.test(entry.name)) continue
    const symbolId = `symbol:${entry.name}`

    const declaredNodes = [...entry.declared].flatMap((id) => {
      const node = nodes.get(id)

      return node ? [node] : []
    })

    const project = declaredNodes[0]?.project ?? projects[0]?.id ?? "project"
    addNode({ id: symbolId, name: entry.name, type: "symbol", project })

    for (const fileId of entry.declared) addLink(fileId, symbolId, "symbol")

    for (const fileId of entry.imported) addLink(fileId, symbolId, "symbol")
  }

  return { nodes: [...nodes.values()], links }
}

export function clusterAutoGraph(graph: AutoGraph) {
  const groups = new Map<string, AutoGraphNode[]>()

  for (const node of graph.nodes) {
    if (node.type === "tag" || node.type === "symbol") continue
    const list = groups.get(node.project) ?? []
    list.push(node)
    groups.set(node.project, list)
  }

  return groups
}
