import { createMemo, createResource, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useNavigate, useParams } from "@solidjs/router"
import { base64Decode } from "@opencode/util/encode"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Markdown } from "@opencode/session-ui/markdown"
import { MarkdownProvider } from "@opencode/session-ui/context/markdown"
import { useServerSDK } from "@/runtime/server/client"
import { ServerProvider } from "@/runtime/server/current"
import { useServers } from "@/runtime/server/registry"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { showToast } from "@/shell/notifications/toast"
import { buildVaultGraph, type VaultGraphNode } from "./graph-data"
import { AutoVaultPage } from "./auto"

type Entry = { name: string; path: string; type: "file" | "directory"; ignored: boolean }

function toEntry(entry: { path: string; type: "file" | "directory" }): Entry {
  return {
    ...entry,
    name: entry.path.split(/[/\\]/).pop() || entry.path,
    ignored: false,
  }
}

const DEFAULT_PROTECTED = ["TODO-Colonization.md", "sisyphus/plans"]

const DEFAULT_WRITABLE = ["melting-asphalt", "sources"]

function normalizeRel(input: string) {
  return input
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase()
}

function classifyPath(relPath: string): "protected" | "writable" | "normal" {
  const target = normalizeRel(relPath)

  const under = (entries: string[]) =>
    entries.some((entry) => {
      const base = normalizeRel(entry)

      return target === base || target.startsWith(base + "/")
    })

  if (under(DEFAULT_PROTECTED)) return "protected"

  if (under(DEFAULT_WRITABLE)) return "writable"

  return "normal"
}

const WIKILINK_SCHEME = "wikilink:"

const WIKILINK_PATTERN = /\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g

function transformWikiLinks(text: string): string {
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

      return line.replace(
        WIKILINK_PATTERN,
        (_, target: string, alias: string | undefined) =>
          `[${(alias ?? target).trim()}](#${WIKILINK_SCHEME}${encodeURIComponent(target.trim())})`,
      )
    })
    .join("\n")
}

function basename(input: string) {
  const parts = input.replace(/\\/g, "/").split("/")

  return parts[parts.length - 1] ?? input
}

function decode(text: Uint8Array) {
  return new TextDecoder().decode(text)
}

function colorOf(kind: VaultGraphNode["kind"], ghost: boolean, selected: boolean) {
  if (selected) return "var(--v2-text-text-base, #f5f5f5)"

  if (ghost) return "color-mix(in srgb, var(--v2-text-text-muted, #888) 45%, transparent)"

  if (kind === "protected") return "var(--v2-status-danger, #e5534b)"

  if (kind === "writable") return "var(--v2-text-text-accent, #7c9cff)"

  return "var(--v2-text-text-muted, #9aa0a6)"
}

export function VaultRoute() {
  const params = useParams<{ dir?: string }>()
  const language = useLanguage()
  const servers = useServers()

  const directory = createMemo(() => {
    if (!params.dir) return ""

    try {
      return base64Decode(params.dir)
    } catch {
      return ""
    }
  })

  const conn = createMemo(
    () => servers.visible.find((item) => servers.current(item)) ?? servers.visible[0] ?? servers.list[0],
  )

  return (
    <Show when={directory()} fallback={<AutoVaultPage />}>
      {(dir) => (
        <Show
          when={conn()}
          keyed
          fallback={
            <div
              class="flex min-h-0 flex-1 items-center justify-center p-6 text-[13px]"
              style={{ color: "var(--v2-text-text-muted)" }}
            >
              {language.t("vault.noServer")}
            </div>
          }
        >
          {(connection) => (
            <ServerProvider conn={connection}>
              <VaultPage directory={dir()} />
            </ServerProvider>
          )}
        </Show>
      )}
    </Show>
  )
}

function VaultPage(props: { directory: string }) {
  const sdk = useServerSDK()
  const platform = usePlatform()
  const language = useLanguage()
  const navigate = useNavigate()

  const [selected, setSelected] = createSignal<string>()
  const [view, setView] = createSignal<"preview" | "graph">("graph")
  const [expanded, setExpanded] = createStore<Record<string, boolean>>({ "": true })
  const [dirs, setDirs] = createStore<Record<string, { loading?: boolean; loaded?: boolean; entries?: Entry[] }>>({})

  const list = (dir: string) =>
    sdk.api.file
      .list({ path: dir, location: { directory: props.directory } })
      .then((result) => result.data.map(toEntry))
      .catch((): Entry[] => [])

  const loadDir = async (dir: string) => {
    if (dirs[dir]?.loading || dirs[dir]?.loaded) return
    setDirs(dir, { loading: true, loaded: false, entries: [] })
    const entries = await list(dir)
    setDirs(dir, {
      loading: false,
      loaded: true,
      entries: entries
        .filter((entry) => !entry.name.startsWith(".") && (entry.type === "directory" || /\.md$/i.test(entry.name)))
        .sort((a, b) => (a.type !== b.type ? (a.type === "directory" ? -1 : 1) : a.name.localeCompare(b.name))),
    })
  }

  onMount(() => void loadDir(""))

  const toggleDir = (path: string) => {
    const next = !expanded[path]
    setExpanded(path, next)

    if (next) void loadDir(path)
  }

  const vaultName = createMemo(() => basename(props.directory))

  const selectedTitle = createMemo(() => {
    const path = selected()

    return path ? basename(path).replace(/\.md$/i, "") : undefined
  })

  const openInEditor = () => {
    const path = selected()

    if (!path) return
    const sep = props.directory.includes("\\") ? "\\" : "/"
    const absolute = `${props.directory.replace(/[/\\]+$/, "")}${sep}${sep === "\\" ? path.replace(/\//g, "\\") : path}`
    void platform.openPath?.(absolute)
  }

  return (
    <div
      class="flex size-full min-h-0 w-full flex-1 flex-col self-stretch overflow-hidden rounded-[10px]"
      style={{ background: "var(--v2-background-bg-base)", color: "var(--v2-text-text-base)" }}
    >
      <div class="flex min-h-0 flex-1">
        <aside
          class="flex w-[260px] shrink-0 flex-col border-r"
          style={{ "border-color": "var(--v2-border-border-base)" }}
        >
          <div
            class="flex h-10 shrink-0 items-center gap-2 border-b px-3"
            style={{ "border-color": "var(--v2-border-border-base)" }}
          >
            <Icon name="brain" size="small" />
            <span class="truncate text-[13px] font-medium">{vaultName()}</span>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto py-2" data-scrollable>
            <TreeLevel
              dir=""
              depth={0}
              directory={props.directory}
              dirs={dirs}
              expanded={expanded}
              selected={selected}
              onToggle={toggleDir}
              onSelect={(path) => {
                setSelected(path)
                setView("preview")
              }}
              language={language}
            />
          </div>
        </aside>
        <main class="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            class="flex h-10 shrink-0 items-center justify-between gap-2 border-b px-4"
            style={{ "border-color": "var(--v2-border-border-base)" }}
          >
            <span class="truncate text-[13px] font-medium">
              {view() === "graph" ? language.t("vault.graph") : (selectedTitle() ?? "")}
            </span>
            <div class="flex items-center gap-1">
              <VaultButton active={view() === "preview"} onClick={() => setView("preview")}>
                {language.t("vault.preview")}
              </VaultButton>
              <VaultButton active={view() === "graph"} onClick={() => setView("graph")}>
                {language.t("vault.graph")}
              </VaultButton>
              <Show when={view() === "preview" && selected() && platform.openPath}>
                <VaultButton onClick={openInEditor}>{language.t("vault.openInEditor")}</VaultButton>
              </Show>
              <VaultButton onClick={() => navigate("/")}>{language.t("vault.backHome")}</VaultButton>
            </div>
          </div>
          <Show
            when={view() === "graph"}
            fallback={
              <Show
                when={selected()}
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
                {(path) => (
                  <VaultPreview directory={props.directory} path={path} onSelect={(target) => setSelected(target)} />
                )}
              </Show>
            }
          >
            <VaultGraph
              directory={props.directory}
              selected={selected}
              onSelect={(path) => setSelected(path)}
              language={language}
            />
          </Show>
          <footer
            class="flex h-7 shrink-0 items-center gap-2 border-t px-3 text-[11px]"
            style={{ "border-color": "var(--v2-border-border-base)", color: "var(--v2-text-text-muted)" }}
          >
            <span class="truncate" title={props.directory}>
              {props.directory}
            </span>
          </footer>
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

function TreeLevel(props: {
  dir: string
  depth: number
  directory: string
  dirs: Record<string, { loading?: boolean; loaded?: boolean; entries?: Entry[] }>
  expanded: Record<string, boolean>
  selected: () => string | undefined
  onToggle: (path: string) => void
  onSelect: (path: string) => void
  language: ReturnType<typeof useLanguage>
}) {
  const state = () => props.dirs[props.dir]

  return (
    <Show
      when={state()?.loading}
      fallback={
        <For each={state()?.entries ?? []}>
          {(entry) => (
            <>
              <button
                type="button"
                class="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[13px]"
                style={{
                  "padding-left": `${8 + props.depth * 14}px`,
                  background:
                    props.selected() === entry.path
                      ? "var(--v2-overlay-simple-overlay-selected, rgba(128,128,128,.22))"
                      : "transparent",
                }}
                onClick={() => {
                  if (entry.type === "directory") props.onToggle(entry.path)
                  else props.onSelect(entry.path)
                }}
              >
                <Show when={entry.type === "directory"} fallback={<span class="w-3 shrink-0" />}>
                  <Icon
                    name={props.expanded[entry.path] ? "chevron-down" : "chevron-right"}
                    size="small"
                    class="shrink-0"
                  />
                </Show>
                <span class="min-w-0 flex-1 truncate">
                  {entry.type === "file" ? entry.name.replace(/\.md$/i, "") : entry.name}
                </span>
                <Show when={classifyPath(entry.path) === "protected"}>
                  <span class="text-[11px]" aria-hidden>
                    🔒
                  </span>
                </Show>
              </button>
              <Show when={entry.type === "directory" && props.expanded[entry.path]}>
                <TreeLevel
                  dir={entry.path}
                  depth={props.depth + 1}
                  directory={props.directory}
                  dirs={props.dirs}
                  expanded={props.expanded}
                  selected={props.selected}
                  onToggle={props.onToggle}
                  onSelect={props.onSelect}
                  language={props.language}
                />
              </Show>
            </>
          )}
        </For>
      }
    >
      <div class="px-3 py-1 text-[11px]" style={{ color: "var(--v2-text-text-muted)" }}>
        {props.language.t("vault.loading")}
      </div>
    </Show>
  )
}

function VaultPreview(props: { directory: string; path: string; onSelect: (path: string) => void }) {
  const sdk = useServerSDK()
  const language = useLanguage()

  const [content] = createResource(
    () => props.path,
    () =>
      sdk.api.file
        .read({ path: props.path, location: { directory: props.directory } })
        .then((bytes) => {
          // SAFETY: file.read resolves the binary contents of the requested note.
          return decode(bytes as Uint8Array)
        })
        .catch(() => undefined),
  )

  const processed = createMemo(() => {
    const text = content()

    return text === undefined ? undefined : transformWikiLinks(text)
  })

  const resolveWikiLink = async (name: string) => {
    const results = await sdk.api.file
      .find({ location: { directory: props.directory }, query: name, type: "file", limit: 30 })
      .then((x) => {
        // SAFETY: the file.find response carries a data array of matching files.
        return ((x as { data?: Array<{ path: string }> }).data ?? []).map((entry) => entry.path)
      })
      .catch((): string[] => [])

    const markdown = results.filter((entry) => /\.md$/i.test(entry))
    const wanted = `${name.toLowerCase()}.md`
    const exact = markdown.find((entry) => basename(entry).toLowerCase() === wanted)
    const target = exact ?? markdown[0]

    if (!target) {
      showToast({ variant: "error", title: `${language.t("vault.noteNotFound")}: ${name}` })

      return
    }

    props.onSelect(target)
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

    void resolveWikiLink(name)
  }

  return (
    <div class="min-h-0 flex-1 overflow-y-auto" data-scrollable>
      <div class="mx-auto w-full max-w-3xl px-6 py-6" onClick={onClickCapture}>
        <Show
          when={processed() !== undefined}
          fallback={
            <div class="text-[13px]" style={{ color: "var(--v2-text-text-muted)" }}>
              {language.t("vault.loading")}
            </div>
          }
        >
          <MarkdownProvider>
            <Markdown text={processed()!} class="select-text" />
          </MarkdownProvider>
        </Show>
      </div>
    </div>
  )
}

function VaultGraph(props: {
  directory: string
  selected: () => string | undefined
  onSelect: (path: string) => void
  language: ReturnType<typeof useLanguage>
}) {
  const sdk = useServerSDK()
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [data, setData] = createSignal<ReturnType<typeof buildVaultGraph>>({ nodes: [], links: [] })
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const listMarkdownFiles = async (dir: string, depth = 0): Promise<string[]> => {
    if (depth > 12) return []

    const entries = await sdk.api.file
      .list({ path: dir, location: { directory: props.directory } })
      .then((result) => result.data.map(toEntry))
      .catch((): Entry[] => [])

    const out: string[] = []

    for (const entry of entries) {
      if (entry.ignored || entry.name.startsWith(".")) continue

      if (entry.type === "directory") out.push(...(await listMarkdownFiles(entry.path, depth + 1)))
      else if (/\.md$/i.test(entry.name)) out.push(entry.path)
    }

    return out
  }

  const readAll = async (paths: string[]) => {
    const results: { path: string; content: string }[] = []
    const concurrency = 8

    for (let start = 0; start < paths.length; start += concurrency) {
      const batch = paths.slice(start, start + concurrency)

      const contents = await Promise.all(
        batch.map((path) =>
          sdk.api.file
            .read({ path, location: { directory: props.directory } })
            .then((bytes) => {
              // SAFETY: file.read resolves the binary contents of the requested note.
              return decode(bytes as Uint8Array)
            })
            .catch(() => undefined),
        ),
      )

      for (let index = 0; index < batch.length; index++) {
        if (contents[index] !== undefined) results.push({ path: batch[index], content: contents[index]! })
      }
    }

    return results
  }

  const rebuild = async () => {
    try {
      setLoading(true)
      setError("")
      const paths = await listMarkdownFiles("")
      const files = await readAll(paths)

      if (disposed) return
      setData(buildVaultGraph(files, classifyPath))
      setLoading(false)
    } catch (e) {
      if (disposed) return
      setError(e instanceof Error ? e.message : String(e))
      setLoading(false)
    }
  }

  onMount(() => {
    void rebuild()

    const stop = sdk.event.on("filesystem.changed", () => {
      clearTimeout(timer)
      timer = setTimeout(() => void rebuild(), 900)
    })

    onCleanup(() => {
      disposed = true
      stop?.()
      clearTimeout(timer)
    })
  })

  const positions = createMemo(() => {
    const graph = data()
    const map = new Map<string, { x: number; y: number }>()
    const count = graph.nodes.length

    if (!count) return map
    const width = 760
    const height = 520
    const radius = Math.min(width, height) * (count > 40 ? 0.44 : 0.36)
    graph.nodes.forEach((node, index) => {
      const angle = (index / count) * Math.PI * 2 - Math.PI / 2
      map.set(node.id, { x: width / 2 + Math.cos(angle) * radius, y: height / 2 + Math.sin(angle) * radius })
    })

    return map
  })

  const count = createMemo(() => data().nodes.filter((node) => !node.ghost).length)

  return (
    <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div class="min-h-0 flex-1 overflow-auto p-4" data-scrollable>
        <svg viewBox="0 0 760 520" class="h-full min-h-[360px] w-full" role="img">
          <For each={data().links}>
            {(link) => {
              const from = positions().get(link.source)
              const to = positions().get(link.target)

              if (!from || !to) return null

              return (
                <line
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  stroke="var(--v2-border-border-base, rgba(154,160,166,.25))"
                  stroke-width="1"
                />
              )
            }}
          </For>
          <For each={data().nodes}>
            {(node) => {
              const pos = positions().get(node.id)

              if (!pos) return null
              const r = 4 + Math.min(node.degree, 12) * 1.2

              return (
                <g
                  transform={`translate(${pos.x} ${pos.y})`}
                  style={{ cursor: node.ghost ? "default" : "pointer" }}
                  onClick={() => {
                    if (!node.ghost) props.onSelect(node.id)
                  }}
                >
                  <title>{node.name}</title>
                  <circle
                    r={r}
                    fill={colorOf(node.kind, node.ghost, props.selected() === node.id)}
                    stroke={props.selected() === node.id ? "var(--v2-text-text-base, #fff)" : "none"}
                    stroke-width="1.5"
                  />
                  <text
                    y={r + 12}
                    text-anchor="middle"
                    font-size="10"
                    fill="var(--v2-text-text-muted, #9aa0a6)"
                    style={{ "pointer-events": "none" }}
                  >
                    {node.name.slice(0, 22)}
                  </text>
                </g>
              )
            }}
          </For>
        </svg>
      </div>
      <Show when={loading()}>
        <div
          class="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-[13px]"
          style={{ color: "var(--v2-text-text-muted)" }}
        >
          <Loader class="size-4" /> {props.language.t("vault.building")}
        </div>
      </Show>
      <Show when={!loading() && error()}>
        <div
          class="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-[13px]"
          style={{ color: "var(--v2-text-text-muted)" }}
        >
          {props.language.t("vault.buildFailed")}: {error()}
        </div>
      </Show>
      <Show when={!loading() && !error() && count() === 0}>
        <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
          <span class="text-[13px] font-medium">{props.language.t("vault.noNotes")}</span>
          <span class="max-w-[380px] text-[13px]" style={{ color: "var(--v2-text-text-muted)" }}>
            {props.language.t("vault.noNotesHint")}
          </span>
        </div>
      </Show>
      <div class="absolute bottom-2 right-3 text-[11px]" style={{ color: "var(--v2-text-text-muted)" }}>
        {props.language.t("vault.notesCount", { count: count() })}
      </div>
    </div>
  )
}
