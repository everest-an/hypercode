export type VaultGraphNode = {
  id: string
  name: string
  ghost: boolean
  kind: "protected" | "writable" | "normal"
  degree: number
}

export type VaultGraphLink = { source: string; target: string }

export type VaultGraph = { nodes: VaultGraphNode[]; links: VaultGraphLink[] }

const WIKI_LINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g

export function extractWikiLinks(markdown: string): string[] {
  const targets: string[] = []
  let inFence = false
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    for (const match of line.matchAll(WIKI_LINK)) {
      const target = match[1].trim()
      if (target) targets.push(target)
    }
  }
  return targets
}

function basename(path: string) {
  const parts = path.replace(/\\/g, "/").split("/")
  return parts[parts.length - 1] ?? path
}

export function noteName(path: string) {
  return basename(path).replace(/\.md$/i, "")
}

export function buildVaultGraph(
  files: ReadonlyArray<{ path: string; content: string }>,
  classify: (path: string) => "protected" | "writable" | "normal",
): VaultGraph {
  const byName = new Map<string, string>()
  for (const file of files) {
    const key = noteName(file.path).toLowerCase()
    if (!byName.has(key)) byName.set(key, file.path)
  }

  const nodes = new Map<string, VaultGraphNode>()
  const linkKeys = new Set<string>()
  const links: VaultGraphLink[] = []
  const ensureNode = (id: string, name: string, ghost: boolean) => {
    let node = nodes.get(id)
    if (!node) {
      node = { id, name, ghost, kind: ghost ? "normal" : classify(id), degree: 0 }
      nodes.set(id, node)
    }
    return node
  }

  for (const file of files) ensureNode(file.path, noteName(file.path), false)
  for (const file of files) {
    for (const target of extractWikiLinks(file.content)) {
      const resolved = byName.get(target.toLowerCase())
      const targetId = resolved ?? `ghost:${target.toLowerCase()}`
      if (targetId === file.path) continue
      const key = `${file.path}\u0000${targetId}`
      if (linkKeys.has(key)) continue
      linkKeys.add(key)
      const from = ensureNode(file.path, noteName(file.path), false)
      const to = resolved ? ensureNode(resolved, noteName(resolved), false) : ensureNode(targetId, target, true)
      from.degree += 1
      to.degree += 1
      links.push({ source: file.path, target: targetId })
    }
  }

  return { nodes: [...nodes.values()], links }
}
