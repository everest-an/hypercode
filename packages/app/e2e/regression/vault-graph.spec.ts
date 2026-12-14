import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"

const directory = "C:/OpenCode/VaultGraph"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

const notes: Record<string, string> = {
  "A.md": "[[B]]",
  "notes/B.md": "[[A]] [[Missing note]]",
}

test.use({ viewport: { width: 1280, height: 800 } })

// The graph view used to mount canvas at 0x0 and paint nothing when the vault had no resolvable
// notes, which looked like a broken page. It must either draw into a real canvas or say why not.
test("renders the vault graph in a sized canvas with the note count", async ({ page }) => {
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: "proj_vault_graph",
      worktree: directory,
      vcs: "git",
      name: "vault-graph",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [],
    pageMessages: () => ({ items: [] }),
    fileList: (path) => {
      if (path === "") {
        return [
          { name: "notes", path: "notes", type: "directory", ignored: false },
          { name: "A.md", path: "A.md", type: "file", ignored: false },
        ]
      }
      if (path === "notes") return [{ name: "B.md", path: "notes/B.md", type: "file", ignored: false }]
      return []
    },
    fileContent: (path) => {
      if (path === ".opencode/vault.json") return { type: "text", content: "{}" }
      if (path in notes) return { type: "text", content: notes[path] }
      return { type: "text", content: "" }
    },
  })

  await page.goto(`/vault/${base64Encode(directory)}`)
  await page.getByRole("button", { name: "Graph", exact: true }).click()

  await expect(page.getByText("2 notes")).toBeVisible()
  await expect(page.getByText("No notes in this vault yet")).toHaveCount(0)
  await expect(page.getByText("Could not build the graph", { exact: false })).toHaveCount(0)

  const canvas = page.locator("main canvas").first()
  await expect(canvas).toBeVisible()
  await expect.poll(() => canvas.evaluate((element) => element.width * element.height)).toBeGreaterThan(0)
})

test("explains an empty vault instead of showing a blank canvas", async ({ page }) => {
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: "proj_vault_graph_empty",
      worktree: directory,
      vcs: "git",
      name: "vault-graph-empty",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [],
    pageMessages: () => ({ items: [] }),
    fileList: () => [],
    fileContent: () => ({ type: "text", content: "{}" }),
  })

  await page.goto(`/vault/${base64Encode(directory)}`)
  await page.getByRole("button", { name: "Graph", exact: true }).click()

  await expect(page.getByText("No notes in this vault yet")).toBeVisible()
})
