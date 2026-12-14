export function hasCustomAgent(items: Array<{ native?: boolean }>) {
  return items.some((item) => item.native === false)
}

// oh-my-openagent reworks the agent list: it promotes its own Sisyphus workflow, demotes the native
// `build` agent to a subagent, and can replace `plan` with Prometheus. A subagent cannot run a session,
// so the picker must only ever list agents that can actually own one. Two product rules survive that:
// the fast direct builder stays the default when the plugin provides `OpenCode-Builder`, and the native
// `plan` mode stays selectable whenever the plugin leaves it as a primary agent.
const NATIVE_WORK_MODES = new Set(["build", "plan"])

function canRunSession(item: { mode?: string }) {
  return item.mode === undefined || item.mode === "primary" || item.mode === "all"
}

export function selectableAgents<T extends { name: string; mode?: string; hidden?: boolean | null }>(
  items: T[],
) {
  const hasBuilder = items.some((item) => item.name === "OpenCode-Builder" && canRunSession(item))
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.name)) return false
    // The plugin's OpenCode-Builder is the native build prompt re-registered as a primary agent.
    // Showing both would put two identical "OpenCode Build" rows in the picker.
    if (hasBuilder && item.name === "build") return false
    if (!canRunSession(item)) return false
    // Hidden primaries are plumbing (title, summary, compaction). The one exception is a native work
    // mode the plugin hides: if it is still primary it is usable and the product still wants it shown.
    if (item.hidden && !NATIVE_WORK_MODES.has(item.name)) return false
    seen.add(item.name)
    return true
  })
}

export function resolveAgent<T extends { name: string; mode?: string }>(items: T[], name?: string) {
  return (
    items.find((item) => item.name === name) ??
    items.find((item) => item.name === "OpenCode-Builder") ??
    items.find((item) => item.name === "build") ??
    items[0]
  )
}
