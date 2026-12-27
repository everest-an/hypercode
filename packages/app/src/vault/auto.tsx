import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js"
import { useNavigate } from "@solidjs/router"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Markdown } from "@opencode/session-ui/markdown"
import { MarkdownProvider } from "@opencode/session-ui/context/markdown"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useTabs } from "@/shell/tabs/tabs"
import { pathKey } from "@/workspaces/path-key"
import {
  buildAutoVaultGraph,
  isAutoVaultFile,
  isNotePath,
  noteTitle,
  type AutoGraphLink,
  type AutoGraphNode,
  type AutoProject,
} from "./auto-data"

type LoadedProject = AutoProject & { serverKey: ServerConnection.Key }

type Loaded = { projects: LoadedProject[]; graph: ReturnType<typeof buildAutoVaultGraph> }

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".vscode",
  ".hypercode",
])

const COLOR: Record<AutoGraphNode["type"], string> = {
  project: "#7c9cff",
  note: "#f4c95d",
  code: "#54d18f",
  symbol: "#c792ea",
  tag: "#ff8a65",
  session: "#ba68c8",
}

const WIDTH = 900

const HEIGHT = 560

function basename(input: string) {
  return input.replace(/\\/g, "/").split("/").at(-1) ?? input
}

function decode(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes)
}

const WIKILINK_SCHEME = "wikilink:"

function transformWikiLinks(text: string) {
  let fence: string | undefined

  return text
    .split("\n")
    .map((line) => {
      const open = line.match(/^\s*(```|~~~)/)

      if (open) {
        if (!fence) fence = open[1]
        else if (open[1] === fence) fence = undefined

        return line
      }

      if (fence) return line

      return line.replace(/\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, (_, target: string, alias: string | undefined) => {
        return `[${(alias ?? target).trim()}](#${WIKILINK_SCHEME}${encodeURIComponent(target.trim())})`
      })
    })
    .join("\n")
}

function collectOpenDirectories(
  ctx: NonNullable<ReturnType<ReturnType<typeof useGlobal>["serverCtx"]>>,
  serverKey: ServerConnection.Key,
  tabs: ReturnType<typeof useTabs>,
) {
  const directories = new Set<string>()
  const used = ctx.projects.used()

  for (const project of used) directories.add(project.worktree)

  for (const tab of tabs.store) {
    if (tab.server !== serverKey) continue

    if (tab.type === "draft") {
      if (tab.directory) directories.add(tab.directory)
      continue
    }

    const session = ctx.data.session.list().find((item) => item.id === tab.sessionId)
    const project = session ? ctx.projects.forSession(session) : undefined

    if (project) directories.add(project.worktree)
  }

  if (directories.size === 0) {
    const recent = ctx.projects.unique().slice(0, 4)

    for (const project of recent) directories.add(project.worktree)
  }

  return [...directories]
}

async function listPaths(
  ctx: NonNullable<ReturnType<ReturnType<typeof useGlobal>["serverCtx"]>>,
  directory: string,
  limit: number,
) {
  const out: string[] = []
  const queue: { path: string; depth: number }[] = [{ path: "", depth: 0 }]

  while (queue.length && out.length < limit) {
    const current = queue.shift()!

    if (current.depth > 7) continue

    const entries = await ctx.sdk.api.file
      .list({ path: current.path, location: { directory } })
      .then((result) => result.data)
      .catch(() => [])

    const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path))

    for (const entry of sorted) {
      if (out.length >= limit) break
      const name = basename(entry.path)

      if (name.startsWith(".") && name !== ".env.example") continue

      if (entry.type === "directory") {
        if (!IGNORE_DIRS.has(name)) queue.push({ path: entry.path, depth: current.depth + 1 })
        continue
      }

      if (!isAutoVaultFile(entry.path)) continue
      out.push(entry.path)
    }
  }

  return out
}

async function readProjectFiles(
  ctx: NonNullable<ReturnType<ReturnType<typeof useGlobal>["serverCtx"]>>,
  directory: string,
  limit: number,
) {
  const paths = await listPaths(ctx, directory, limit)
  const files: { path: string; content: string }[] = []
  const concurrency = 10

  for (let start = 0; start < paths.length; start += concurrency) {
    const batch = paths.slice(start, start + concurrency)

    const contents = await Promise.all(
      batch.map(async (path) => {
        try {
          const bytes = await ctx.sdk.api.file.read({ path, location: { directory } })
          // SAFETY: file.read returns the binary contents of the requested server file.
          const data = bytes as Uint8Array

          if (data.byteLength > 220_000) return undefined
          const content = decode(data)

          if (!content || content.includes("\u0000")) return undefined

          return { path, content }
        } catch {
          return undefined
        }
      }),
    )

    for (const file of contents) if (file) files.push(file)
  }

  return files
}

export function AutoVaultPage() {
  const language = useLanguage()
  const global = useGlobal()
  const servers = useServers()
  const tabs = useTabs()
  const navigate = useNavigate()
  const platform = usePlatform()

  const [loaded, setLoaded] = createSignal<Loaded>()
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [refreshTick, setRefreshTick] = createSignal(0)
  const [selected, setSelected] = createSignal<string>()
  const [view, setView] = createSignal<"graph" | "preview">("graph")
  const [projectFilter, setProjectFilter] = createSignal<string>()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let scan = 0

  const scheduleRefresh = () => {
    clearTimeout(timer)
    timer = setTimeout(() => setRefreshTick((value) => value + 1), 1200)
  }

  const load = async () => {
    const currentScan = ++scan
    setLoading(true)
    setError("")

    try {
      const projects: LoadedProject[] = []
      const seen = new Set<string>()

      for (const conn of servers.visible) {
        const key = ServerConnection.key(conn)
        const ctx = global.serverCtx(key)

        if (!ctx || ctx.sdk.connection.status() !== "connected") continue
        const directories = collectOpenDirectories(ctx, key, tabs)

        for (const directory of directories) {
          if (projects.length >= 7) break
          const dedupe = `${key}:${pathKey(directory)}`

          if (seen.has(dedupe)) continue
          seen.add(dedupe)
          const project = ctx.projects.forDirectory(directory)
          const worktree = project?.worktree ?? directory
          const name = project ? project.worktree.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || project.worktree : basename(worktree)
          const id = `project:${key}:${pathKey(worktree)}`

          const sessions = ctx.data.session
            .list()
            .filter((session) => {
              const owner = ctx.projects.forSession(session)

              return owner ? pathKey(owner.worktree) === pathKey(worktree) : false
            })
            .sort((a, b) => (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0))
            .slice(0, 10)
            .map((session) => ({ id: session.id, title: session.title || basename(worktree) }))

          const files = await readProjectFiles(ctx, directory, 110)

          if (currentScan !== scan || disposed) return
          projects.push({
            id,
            name,
            directory,
            serverKey: key,
            files,
            sessions,
          })
        }
      }

      const graph = buildAutoVaultGraph(projects)

      if (currentScan !== scan || disposed) return
      setLoaded({ projects, graph })
    } catch (e) {
      if (currentScan !== scan || disposed) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (currentScan === scan && !disposed) setLoading(false)
    }
  }

  createEffect(() => {
    refreshTick()
    tabs.store
    servers.visible
    void load()
  })

  onMount(() => {
    const stops: (() => void)[] = []

    for (const conn of servers.visible) {
      const ctx = global.serverCtx(ServerConnection.key(conn))

      if (!ctx) continue
      const stop = ctx.sdk.event.on("filesystem.changed", scheduleRefresh)

      if (stop) stops.push(stop)
    }

    const interval = setInterval(() => setRefreshTick((value) => value + 1), 45_000)
    onCleanup(() => {
      disposed = true
      clearTimeout(timer)
      clearInterval(interval)
      stops.forEach((stop) => stop())
    })
  })

  const visibleGraph = createMemo(() => {
    const data = loaded()

    if (!data) {
      const nodes: AutoGraphNode[] = []
      const links: AutoGraphLink[] = []

      return { nodes, links }
    }

    const filter = projectFilter()
    const groups = new Map<string, AutoGraphNode[]>()

    for (const node of data.graph.nodes) {
      if (filter && node.project !== filter) continue
      const list = groups.get(node.project) ?? []
      list.push(node)
      groups.set(node.project, list)
    }

    const keep = new Set<string>()

    for (const list of groups.values()) {
      const projectNode = list.find((node) => node.type === "project")

      if (projectNode) keep.add(projectNode.id)
      const limit = filter ? 110 : 24
      list
        .filter((node) => node.type !== "project")
        .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name))
        .slice(0, limit)
        .forEach((node) => keep.add(node.id))
    }

    let nodes = data.graph.nodes.filter((node) => keep.has(node.id))

    if (!filter && nodes.length > 220) {
      const projects = nodes.filter((node) => node.type === "project")
      const projectIds = new Set(projects.map((node) => node.id))

      const others = nodes
        .filter((node) => !projectIds.has(node.id))
        .sort((a, b) => b.degree - a.degree)
        .slice(0, Math.max(0, 220 - projects.length))

      const kept = new Set([...projectIds, ...others.map((node) => node.id)])
      nodes = nodes.filter((node) => kept.has(node.id))
    }

    const nodeIds = new Set(nodes.map((node) => node.id))
    const links = data.graph.links.filter((link) => nodeIds.has(link.source) && nodeIds.has(link.target))

    return { nodes, links }
  })

  const layout = createMemo(() => {
    const { nodes } = visibleGraph()
    const positions = new Map<string, { x: number; y: number }>()
    const clusters: { id: string; name: string; x: number; y: number; width: number; height: number }[] = []
    const groups = new Map<string, AutoGraphNode[]>()

    for (const node of nodes) {
      const list = groups.get(node.project) ?? []
      list.push(node)
      groups.set(node.project, list)
    }

    const keyLabel = (key: string) =>
      groups.get(key)?.find((node) => node.type === "project")?.name ??
      loaded()?.projects.find((item) => item.id === key)?.name ??
      key

    const keys = [...groups.keys()].sort((a, b) => keyLabel(a).localeCompare(keyLabel(b)))
    const cols = Math.max(1, Math.ceil(Math.sqrt(keys.length)))
    const rows = Math.max(1, Math.ceil(keys.length / cols))
    const cellW = WIDTH / cols
    const cellH = HEIGHT / rows
    keys.forEach((key, index) => {
      const col = index % cols
      const row = Math.floor(index / cols)
      const cellX = cellW * col
      const cellY = cellH * row
      const cx = cellX + cellW / 2
      const contentTop = cellY + 24
      const contentHeight = Math.max(40, cellH - 32)
      const cy = contentTop + contentHeight / 2
      const list = groups.get(key) ?? []
      const projectNode = list.find((node) => node.type === "project")

      const others = list
        .filter((node) => node.type !== "project")
        .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name))

      clusters.push({
        id: key,
        name: keyLabel(key),
        x: cellX + 5,
        y: cellY + 5,
        width: cellW - 10,
        height: cellH - 10,
      })

      if (projectNode) positions.set(projectNode.id, { x: cx, y: cy })
      const maxRadius = Math.max(10, Math.min(cellW / 2 - 22, contentHeight / 2 - 10))
      const minRadius = projectNode ? 26 : 8
      others.forEach((node, nodeIndex) => {
        if (!projectNode && others.length === 1) {
          positions.set(node.id, { x: cx, y: cy })

          return
        }

        const fraction = others.length > 1 ? Math.sqrt((nodeIndex + 0.4) / others.length) : 0
        const radius = minRadius + fraction * Math.max(0, maxRadius - minRadius)
        const angle = nodeIndex * 2.399963229728653 + index * 0.7
        positions.set(node.id, {
          x: Math.max(cellX + 16, Math.min(cellX + cellW - 16, cx + Math.cos(angle) * radius)),
          y: Math.max(contentTop + 9, Math.min(cellY + cellH - 12, cy + Math.sin(angle) * radius * 0.92)),
        })
      })
    })

    return { positions, clusters }
  })

  const labelIds = createMemo(() => {
    const ids = new Set<string>()
    const selectedId = selected()

    if (selectedId) ids.add(selectedId)
    const byProject = new Map<string, AutoGraphNode[]>()

    for (const node of visibleGraph().nodes) {
      if (node.type === "project") continue
      const list = byProject.get(node.project) ?? []
      list.push(node)
      byProject.set(node.project, list)
    }

    for (const list of byProject.values()) {
      list
        .sort((a, b) => b.degree - a.degree || a.name.localeCompare(b.name))
        .slice(0, 2)
        .forEach((node) => ids.add(node.id))
    }

    return ids
  })

  const selectedNode = createMemo(() => loaded()?.graph.nodes.find((node) => node.id === selected()))

  const selectionContext = createMemo(() => {
    const node = selectedNode()

    if (!node) return undefined
    const project = loaded()?.projects.find((item) => item.id === node.project)
    const ctx = project ? global.serverCtx(project.serverKey) : undefined

    return project && ctx ? { node, project, ctx } : undefined
  })

  const [preview] = createResource(selectionContext, async (context) => {
    if (!context || !context.node.path) return undefined

    try {
      const bytes = await context.ctx.sdk.api.file.read({
        path: context.node.path,
        location: { directory: context.project.directory },
      })

      // SAFETY: file.read returns the binary contents of the requested server file.
      return decode(bytes as Uint8Array)
    } catch {
      return undefined
    }
  })

  const projectOptions = createMemo(() => {
    const data = loaded()

    if (!data) return []

    return data.projects
  })

  const projectName = (id: string | undefined) => {
    if (!id) return undefined

    return loaded()?.projects.find((project) => project.id === id)?.name ?? loaded()?.graph.nodes.find((node) => node.id === id)?.name
  }

  const selectNode = (node: AutoGraphNode) => {
    setSelected(node.id)

    if (node.type === "note" || node.type === "code") setView("preview")
  }

  const openInEditor = () => {
    const context = selectionContext()

    if (!context?.node.path || !platform.openPath) return
    const sep = context.project.directory.includes("\\") ? "\\" : "/"
    const absolute = `${context.project.directory.replace(/[/\\]+$/, "")}${sep}${sep === "\\" ? context.node.path.replace(/\//g, "\\") : context.node.path}`
    void platform.openPath(absolute)
  }

  const resolveWikiLink = (name: string) => {
    const nodes = loaded()?.graph.nodes ?? []
    const wanted = name.replace(/\.md$/i, "").toLowerCase()

    const target = nodes.find(
      (node) => (node.type === "note" || node.type === "code") && noteTitle(node.name).toLowerCase() === wanted,
    )

    if (target) {
      setSelected(target.id)
      setView("preview")
    }
  }

  const onClickCapture = (event: MouseEvent) => {
    // SAFETY: click events captured on the preview container target DOM elements.
    const target = event.target as HTMLElement | null
    const anchor = target?.closest?.("a")

    if (!anchor) return
    const href = anchor.getAttribute("href") ?? ""
    const index = href.indexOf(WIKILINK_SCHEME)

    if (index === -1) return
    event.preventDefault()
    event.stopPropagation()
    let name = href.slice(index + WIKILINK_SCHEME.length)

    try {
      name = decodeURIComponent(name)
    } catch {}

    resolveWikiLink(name)
  }

  const noteCount = createMemo(() => loaded()?.graph.nodes.filter((node) => node.type === "note" && !node.ghost).length ?? 0)

  return (
    <div
      class="flex size-full min-h-0 w-full flex-1 flex-col self-stretch overflow-hidden rounded-[10px]"
      style={{ background: "var(--v2-background-bg-base)", color: "var(--v2-text-text-base)" }}
    >
      <div class="flex min-h-0 flex-1">
        <aside
          class="flex w-[240px] shrink-0 flex-col border-r"
          style={{ "border-color": "var(--v2-border-border-base)" }}
        >
          <div
            class="flex h-10 shrink-0 items-center gap-2 border-b px-3"
            style={{ "border-color": "var(--v2-border-border-base)" }}
          >
            <Icon name="brain" size="small" />
            <span class="truncate text-[13px] font-medium">{language.t("vault.open")}</span>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto py-2" data-scrollable>
            <For each={projectOptions()}>
              {(project) => (
                <button
                  type="button"
                  class="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-left text-[13px]"
                  style={{
                    background:
                      projectFilter() === project.id
                        ? "var(--v2-overlay-simple-overlay-selected, rgba(128,128,128,.22))"
                        : "transparent",
                  }}
                  onClick={() => {
                    setProjectFilter(projectFilter() === project.id ? undefined : project.id)
                    setView("graph")
                  }}
                >
                  <span class="size-1.5 shrink-0 rounded-full" style={{ background: COLOR.project }} />
                  <span class="min-w-0 flex-1 truncate" title={project.directory}>
                    {project.name}
                  </span>
                  <span class="text-[11px]" style={{ color: "var(--v2-text-text-muted)" }}>
                    {project.files.filter((file) => isNotePath(file.path)).length}
                  </span>
                </button>
              )}
            </For>
          </div>
          <div
            class="border-t px-3 py-2 text-[11px]"
            style={{ "border-color": "var(--v2-border-border-base)", color: "var(--v2-text-text-muted)" }}
          >
            {language.t("vault.notesCount", { count: noteCount() })}
          </div>
        </aside>
        <main class="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            class="flex h-10 shrink-0 items-center justify-between gap-2 border-b px-4"
            style={{ "border-color": "var(--v2-border-border-base)" }}
          >
            <span class="truncate text-[13px] font-medium">
              {view() === "graph"
                ? (projectFilter() ? projectName(projectFilter()) : language.t("vault.graph"))
                : (selectedNode()?.name ?? language.t("vault.preview"))}
            </span>
            <div class="flex items-center gap-1">
              <VaultButton
                active={view() === "graph"}
                onClick={() => {
                  setView("graph")
                  setRefreshTick((value) => value + 1)
                }}
              >
                {language.t("vault.graph")}
              </VaultButton>
              <Show when={selectedNode()?.type === "note" || selectedNode()?.type === "code"}>
                <VaultButton active={view() === "preview"} onClick={() => setView("preview")}>
                  {language.t("vault.preview")}
                </VaultButton>
              </Show>
              <Show when={view() === "preview" && selectionContext()?.node.path && platform.openPath}>
                <VaultButton onClick={openInEditor}>{language.t("vault.openInEditor")}</VaultButton>
              </Show>
              <VaultButton onClick={() => navigate("/")}>{language.t("vault.backHome")}</VaultButton>
            </div>
          </div>
          <Show
            when={view() === "graph"}
            fallback={
              <Show
                when={selectionContext()}
                keyed
                fallback={
                  <div
                    class="flex min-h-0 flex-1 items-center justify-center text-[13px]"
                    style={{ color: "var(--v2-text-text-muted)" }}
                  >
                    {language.t("vault.selectNote")}
                  </div>
                }
              >
                {(context) => (
                  <div class="min-h-0 flex-1 overflow-y-auto" data-scrollable>
                    <div class="mx-auto w-full max-w-3xl px-6 py-6" onClick={onClickCapture}>
                      <Show
                        when={preview.loading || preview.state === "ready"}
                        fallback={
                          <div class="text-[13px]" style={{ color: "var(--v2-text-text-muted)" }}>
                            {language.t("vault.noteNotFound")}
                          </div>
                        }
                      >
                        <Show
                          when={!preview.loading}
                          fallback={
                            <div class="flex items-center gap-2 text-[13px]" style={{ color: "var(--v2-text-text-muted)" }}>
                              <Loader class="size-4" /> {language.t("vault.loading")}
                            </div>
                          }
                        >
                          <Show
                            when={isNotePath(context.node.path ?? "")}
                            fallback={
                              <pre class="select-text overflow-x-auto whitespace-pre-wrap break-words text-[12px] leading-5">
                                {preview.latest ?? ""}
                              </pre>
                            }
                          >
                            <MarkdownProvider>
                              <Markdown text={transformWikiLinks(preview.latest ?? "")} class="select-text" />
                            </MarkdownProvider>
                          </Show>
                        </Show>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            }
          >
            <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              <div class="min-h-0 flex-1 overflow-auto p-4" data-scrollable>
                <Show
                  when={loaded() && visibleGraph().nodes.length > 0}
                  fallback={
                    <div class="flex h-full min-h-[320px] flex-col items-center justify-center gap-2 p-6 text-center">
                      <Show
                        when={!loading()}
                        fallback={
                          <div class="flex items-center gap-2 text-[13px]" style={{ color: "var(--v2-text-text-muted)" }}>
                            <Loader class="size-4" /> {language.t("vault.building")}
                          </div>
                        }
                      >
                        <span class="text-[13px] font-medium">{language.t("vault.noNotes")}</span>
                        <span class="max-w-[420px] text-[13px]" style={{ color: "var(--v2-text-text-muted)" }}>
                          {language.t("vault.noNotesHint")}
                        </span>
                      </Show>
                    </div>
                  }
                >
                  <svg
                    viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                    class="h-full min-h-[420px] w-full"
                    role="img"
                    aria-label={language.t("vault.graph")}
                  >
                    <For each={layout().clusters}>
                      {(cluster) => (
                        <g>
                          <rect
                            x={cluster.x}
                            y={cluster.y}
                            width={cluster.width}
                            height={cluster.height}
                            rx="14"
                            fill="var(--v2-background-bg-deep, rgba(128,128,128,.08))"
                            stroke="var(--v2-border-border-base, rgba(154,160,166,.25))"
                            stroke-width="1"
                          />
                          <text
                            x={cluster.x + 12}
                            y={cluster.y + 19}
                            font-size="11"
                            font-weight="700"
                            fill={COLOR.project}
                            style={{ cursor: "pointer" }}
                            onClick={() => {
                              setProjectFilter(projectFilter() === cluster.id ? undefined : cluster.id)
                            }}
                          >
                            {cluster.name.length > 26 ? `${cluster.name.slice(0, 25)}…` : cluster.name}
                          </text>
                        </g>
                      )}
                    </For>
                    <For each={visibleGraph().links}>
                      {(link) => {
                        const from = layout().positions.get(link.source)
                        const to = layout().positions.get(link.target)

                        if (!from || !to) return null
                        const selectedId = selected()
                        const highlight = selectedId === link.source || selectedId === link.target
                        const strong = link.kind === "import" || link.kind === "wiki"

                        return (
                          <line
                            x1={from.x}
                            y1={from.y}
                            x2={to.x}
                            y2={to.y}
                            stroke={highlight ? "#8fb3ff" : "#6e7a8a"}
                            stroke-opacity={highlight ? 0.85 : strong ? 0.35 : 0.16}
                            stroke-width={highlight ? 1.8 : 0.8}
                          />
                        )
                      }}
                    </For>
                    <For each={visibleGraph().nodes}>
                      {(node) => {
                        const pos = layout().positions.get(node.id)

                        if (!pos) return null
                        const r = node.type === "project" ? 13 : 3.8 + Math.min(node.degree, 8) * 0.72
                        const isSelected = selected() === node.id

                        return (
                          <g
                            style={{ cursor: node.type === "project" ? "default" : "pointer" }}
                            onClick={() => {
                              if (node.type === "project") {
                                setProjectFilter(projectFilter() === node.id ? undefined : node.id)
                                setView("graph")
                              } else {
                                selectNode(node)
                              }
                            }}
                          >
                            <title>{node.name}</title>
                            <circle
                              cx={pos.x}
                              cy={pos.y}
                              r={isSelected ? r + 2.5 : r}
                              fill={COLOR[node.type]}
                              fill-opacity={node.ghost ? 0.5 : 1}
                              stroke={isSelected ? "var(--v2-text-text-base, #fff)" : "var(--v2-background-bg-base, #111)"}
                              stroke-width={isSelected ? 2.2 : 1}
                            />
                            <Show
                              when={node.type !== "project" && (labelIds().has(node.id) || isSelected)}
                            >
                              <text
                                x={pos.x}
                                y={pos.y + r + 11}
                                text-anchor="middle"
                                font-size="9"
                                font-weight={isSelected ? "700" : "400"}
                                fill={isSelected ? "var(--v2-text-text-base, #fff)" : "var(--v2-text-text-muted, #9aa0a6)"}
                                style={{ "pointer-events": "none" }}
                              >
                                {node.name.length > 18 ? `${node.name.slice(0, 17)}…` : node.name}
                              </text>
                            </Show>
                          </g>
                        )
                      }}
                    </For>
                  </svg>
                </Show>
              </div>
              <Show when={loading()}>
                <div
                  class="pointer-events-none absolute right-3 top-3 flex items-center gap-2 rounded-full px-2 py-1 text-[11px]"
                  style={{
                    color: "var(--v2-text-text-muted)",
                    background: "var(--v2-background-bg-base, #111)",
                  }}
                >
                  <Loader class="size-3" />
                </div>
              </Show>
              <Show when={!loading() && error()}>
                <div
                  class="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-[13px]"
                  style={{ color: "var(--v2-text-text-muted)" }}
                >
                  {language.t("vault.buildFailed")}: {error()}
                </div>
              </Show>
              <footer
                class="flex h-7 shrink-0 items-center gap-2 border-t px-3 text-[11px]"
                style={{ "border-color": "var(--v2-border-border-base)", color: "var(--v2-text-text-muted)" }}
              >
                <span class="truncate">
                  {selectedNode()?.path ?? projectFilter() ?? projectName(selectedNode()?.project) ?? ""}
                </span>
              </footer>
            </div>
          </Show>
        </main>
      </div>
    </div>
  )
}

function VaultButton(props: { active?: boolean; onClick: () => void; children: JSX.Element }) {
  return (
    <button
      type="button"
      class="rounded-[4px] px-2 py-1 text-[12px]"
      style={{
        background: props.active ? "var(--v2-overlay-simple-overlay-pressed, rgba(128,128,128,.2))" : "transparent",
        color: "var(--v2-text-text-base)",
      }}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  )
}
