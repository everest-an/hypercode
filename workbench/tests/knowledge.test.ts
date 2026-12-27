import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildLocalProjectGraph,
  buildWorkspaceGraph,
  __test,
  type WorkspaceRecords,
} from "../apps/server/src/knowledge.ts";

const meta = { abs: "/tmp/file", mtimeMs: 1, size: 100 };

test("parses notes and code into links, tags and symbols", () => {
  const note = __test.parseContent(
    "notes/roadmap.md",
    "---\ntags: [roadmap, q2]\n---\n# Roadmap\nLink to [[Architecture]] and [spec](./spec.md). #voice",
    meta,
  );
  assert.deepEqual(note.tags.sort(), ["q2", "roadmap", "voice"]);
  assert.deepEqual(note.wiki, ["Architecture"]);
  assert.deepEqual(note.mdLinks, ["./spec.md"]);

  const code = __test.parseContent(
    "src/voice.ts",
    'import { transcribe, VoiceConfig } from "./audio";\nexport function startVoice(config: VoiceConfig) { return transcribe(config) }\n',
    meta,
  );
  assert.equal(code.symbols.includes("startVoice"), true);
  const voiceImport = code.imports.find((entry) => entry.source === "./audio");
  assert.ok(voiceImport);
  assert.deepEqual(voiceImport.symbols.sort(), ["VoiceConfig", "transcribe"]);
});

test("builds a cross-project graph with wiki, import and symbol links", () => {
  const projectA = {
    id: "local:a",
    name: "Alpha",
    kind: "local" as const,
    path: "/repos/alpha",
  };
  const projectB = {
    id: "local:b",
    name: "Beta",
    kind: "local" as const,
    path: "/repos/beta",
  };
  const sources = [
    {
      project: projectA,
      files: [
        __test.parseContent("README.md", "See [[Design]] and #shared", meta),
        __test.parseContent(
          "src/audio.ts",
          "export function transcribe() { return 'ok' }\nexport interface VoiceConfig { lang: string }\n",
          meta,
        ),
        __test.parseContent("src/voice.ts", 'import { transcribe } from "./audio"\nexport function startVoice() { return transcribe() }\n', meta),
      ],
    },
    {
      project: projectB,
      files: [
        __test.parseContent("notes/Design.md", "# Design\nUse #shared patterns from [[README]]", meta),
        __test.parseContent("src/impl.ts", 'export function transcribe() { return "ok" }\nimport { VoiceConfig } from "../../alpha/src/audio"\n', meta),
      ],
    },
  ];
  const graph = buildLocalProjectGraph(sources);
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  assert.ok(nodeIds.has("file:local:a:src/audio.ts"));
  assert.ok(nodeIds.has("file:local:b:notes/Design.md"));

  const wikiLinks = graph.links.filter((link) => link.kind === "wiki");
  assert.ok(
    wikiLinks.some(
      (link) => link.source === "file:local:a:README.md" && link.target === "file:local:b:notes/Design.md",
    ),
    "wiki link resolves across projects",
  );
  assert.ok(
    graph.links.some(
      (link) => link.source === "file:local:a:src/voice.ts" && link.target === "file:local:a:src/audio.ts" && link.kind === "import",
    ),
  );
  const sharedSymbol = graph.nodes.find((node) => node.type === "symbol" && node.label === "transcribe");
  assert.ok(sharedSymbol, "shared symbol node is created");
  assert.ok(graph.links.some((link) => link.source === "file:local:a:src/audio.ts" && link.target === sharedSymbol.id));
  assert.ok(graph.links.some((link) => link.source === "file:local:b:src/impl.ts" && link.target === sharedSymbol.id));

  const sharedTag = graph.nodes.find((node) => node.type === "tag" && node.label === "#shared");
  assert.ok(sharedTag, "shared tag connects notes across projects");
  assert.ok(graph.links.some((link) => link.source === "file:local:a:README.md" && link.target === sharedTag.id));
  assert.ok(graph.links.some((link) => link.source === "file:local:b:notes/Design.md" && link.target === sharedTag.id));
});

test("workspace graph links tasks, artifacts, files, memories and shared concepts", () => {
  const now = new Date().toISOString();
  const records: WorkspaceRecords = {
    tasks: [
      {
        id: "task-1",
        title: "Launch plan",
        prompt: "Prepare launch plan for HyperCode voice dictation",
        kind: "agent",
        status: "succeeded",
        goalId: "goal-1",
        plan: [],
        evidence: [],
        input: { project: "HyperCode Cloud" },
        state: {},
        createdAt: now,
        updatedAt: now,
        attempts: 1,
        artifactIds: ["artifact-1"],
        result: "Launch plan ready",
      } as WorkspaceRecords["tasks"][number],
    ],
    goals: [
      {
        id: "goal-1",
        title: "Ship voice input",
        description: "Add voice dictation to local and cloud",
        category: "Work",
        status: "active",
        milestones: [],
        createdAt: now,
      },
    ],
    ideas: [],
    memories: [
      {
        id: "memory-1",
        text: "Customer asked for voice dictation in the cloud workspace",
        source: "chat",
        createdAt: now,
      },
    ],
    artifacts: [
      {
        id: "artifact-1",
        taskId: "task-1",
        kind: "report",
        title: "Voice dictation rollout",
        summary: "Rollout steps for voice dictation",
        data: {},
        createdAt: now,
      },
    ],
    files: [
      {
        id: "file-1",
        name: "launch-notes.md",
        mimeType: "text/markdown",
        size: 120,
        pageCount: 0,
        url: "",
        createdAt: now,
        source: "upload",
      },
    ],
    fileTexts: new Map([["file-1", "Launch notes mention voice dictation and [[Ship voice input]]"]]),
    mails: [],
    events: [],
    browsers: [],
    messages: [{ role: "user", text: "Please check the voice dictation launch notes" }],
  };
  const graph = buildWorkspaceGraph(records);
  const ids = new Set(graph.nodes.map((node) => node.id));
  assert.ok(ids.has("task:task-1"));
  assert.ok(ids.has("artifact:artifact-1"));
  assert.ok(ids.has("file:file-1"));
  assert.ok(ids.has("goal:goal-1"));
  assert.ok(ids.has("memory:memory-1"));
  assert.ok(graph.links.some((link) => link.source === "task:task-1" && link.target === "artifact:artifact-1"));
  assert.ok(graph.links.some((link) => link.source === "task:task-1" && link.target === "goal:goal-1"));
  assert.ok(graph.nodes.some((node) => node.type === "project" && node.label === "HyperCode Cloud"));
  assert.ok(
    graph.links.some((link) => link.kind === "related" && link.target.startsWith("concept:")),
    "shared terms create concept links",
  );
});
