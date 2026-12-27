import { expect, test } from "bun:test"
import { buildAutoVaultGraph, isAutoVaultFile, type AutoProject } from "./auto-data"

test("auto vault discovers notes, code and cross-project links without a folder picker", () => {
  expect(isAutoVaultFile("src/index.ts")).toBe(true)
  expect(isAutoVaultFile("notes/roadmap.md")).toBe(true)
  expect(isAutoVaultFile("node_modules/pkg/index.js")).toBe(true)
  expect(isAutoVaultFile("pnpm-lock.yaml")).toBe(false)
  expect(isAutoVaultFile("logo.png")).toBe(false)

  const projects: AutoProject[] = [
    {
      id: "project:a",
      name: "alpha",
      directory: "/work/alpha",
      files: [
        { path: "README.md", content: "See [[Design]] #shared" },
        { path: "src/audio.ts", content: "export function transcribe() { return 'ok' }\n" },
        { path: "src/voice.ts", content: 'import { transcribe } from "./audio"\nexport function startVoice() { return transcribe() }\n' },
      ],
      sessions: [{ id: "ses_1", title: "Voice work" }],
    },
    {
      id: "project:b",
      name: "beta",
      directory: "/work/beta",
      files: [
        { path: "notes/Design.md", content: "# Design #shared" },
        { path: "src/impl.ts", content: 'import { transcribe } from "../../alpha/src/audio"\nexport function transcribe() { return "ok" }\n' },
      ],
      sessions: [],
    },
  ]

  const graph = buildAutoVaultGraph(projects)
  const ids = new Set(graph.nodes.map((node) => node.id))
  expect(ids.has("project:a")).toBe(true)
  expect(ids.has("project:b")).toBe(true)
  expect(ids.has("project:a:README.md")).toBe(true)
  expect(ids.has("project:b:notes/Design.md")).toBe(true)

  expect(
    graph.links.some(
      (link) => link.source === "project:a:README.md" && link.target === "project:b:notes/Design.md" && link.kind === "wiki",
    ),
  ).toBe(true)
  expect(
    graph.links.some(
      (link) => link.source === "project:a:src/voice.ts" && link.target === "project:a:src/audio.ts" && link.kind === "import",
    ),
  ).toBe(true)
  expect(
    graph.links.some(
      (link) => link.source === "project:a:src/audio.ts" && link.target === "symbol:transcribe",
    ),
  ).toBe(true)
  expect(
    graph.links.some(
      (link) => link.source === "project:b:src/impl.ts" && link.target === "symbol:transcribe",
    ),
  ).toBe(true)
  expect(graph.links.some((link) => link.kind === "tag" && link.source === "project:b:notes/Design.md")).toBe(true)
  expect(graph.links.some((link) => link.kind === "session" && link.target === "project:a:session:ses_1")).toBe(true)
})
