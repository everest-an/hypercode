export function hasCustomAgent(items: Array<{ native?: boolean }>) {
  return items.some((item) => item.native === false)
}

// oh-my-openagent demotes the native `build` and `plan` agents to subagents and hides them so its
// Sisyphus workflow can own the session. HyperCode still wants them as selectable work modes: `build`
// is the fast direct executor, and `plan` is the read-only planning mode. Keep them in the picker even
// when the plugin marks them hidden, and avoid showing both `build` and the plugin's `OpenCode-Builder`
// replacement under the same label.
const NATIVE_WORK_MODES = new Set(["build", "plan"])

export function selectableAgents<T extends { name: string; mode?: string; hidden?: boolean }>(items: T[]) {
  const hasBuilder = items.some((item) => item.name === "OpenCode-Builder")
  return items.filter((item) => {
    if (hasBuilder && item.name === "build") return false
    if (NATIVE_WORK_MODES.has(item.name)) return true
    return item.mode !== "subagent" && !item.hidden
  })
}

export function resolveAgent<T extends { name: string }>(items: T[], name?: string) {
  return (
    items.find((item) => item.name === name) ??
    items.find((item) => item.name === "OpenCode-Builder") ??
    items.find((item) => item.name === "build") ??
    items[0]
  )
}
