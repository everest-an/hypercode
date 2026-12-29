import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Artifact, BrowserSession, CalendarEvent, Mail } from "../../../packages/domain/src/index.ts";
import type {
  AgentArtifact,
  AgentMemory,
  AgentTask,
  Goal,
  Idea,
} from "../../../packages/domain/src/agent.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { extractPdfText } from "./engine/attachments.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";

export type KnowledgeNodeType =
  | "project"
  | "file"
  | "note"
  | "code"
  | "symbol"
  | "tag"
  | "concept"
  | "task"
  | "goal"
  | "idea"
  | "memory"
  | "chat"
  | "mail"
  | "event"
  | "browser"
  | "artifact";

export type KnowledgeLinkKind =
  | "contains"
  | "import"
  | "wiki"
  | "references"
  | "symbol"
  | "tag"
  | "related"
  | "mentions"
  | "evidence"
  | "goal"
  | "task";

export interface KnowledgeProject {
  id: string;
  name: string;
  kind: "local" | "workspace";
  path?: string;
  description?: string;
  updatedAt?: string;
}

export interface KnowledgeNode {
  id: string;
  type: KnowledgeNodeType;
  label: string;
  project?: string;
  path?: string;
  detail?: string;
  ghost?: boolean;
  degree?: number;
  meta?: Record<string, string | number | boolean | undefined>;
}

export interface KnowledgeLink {
  source: string;
  target: string;
  kind: KnowledgeLinkKind;
}

export interface KnowledgeGraph {
  generatedAt: string;
  projects: KnowledgeProject[];
  nodes: KnowledgeNode[];
  links: KnowledgeLink[];
  stats: {
    projects: number;
    files: number;
    notes: number;
    symbols: number;
    topics: number;
    entities: number;
    links: number;
  };
  sources: string[];
  truncated?: boolean;
}

const NOTE_EXTS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);
const CODE_EXTS = new Set([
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
  ".kts",
  ".c",
  ".h",
  ".cc",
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
  ".ps1",
  ".vue",
  ".svelte",
  ".swift",
  ".dart",
  ".lua",
  ".xml",
  ".csv",
]);
const TEXT_EXTS = new Set([...NOTE_EXTS, ...CODE_EXTS]);
const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "coverage",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".vscode",
  ".hypercode",
  ".hypercode-review.git",
  "logs",
  "log",
  "tmp",
  "temp",
  ".pnpm-store",
  "Pods",
  ".gradle",
  ".mvn",
  ".dart_tool",
]);
const IGNORE_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "composer.lock",
  "poetry.lock",
  "uv.lock",
  "Gemfile.lock",
]);
const MAX_FILE_BYTES = 220_000;
const MAX_LOCAL_PROJECTS = 6;
const MAX_LOCAL_FILES = 600;
const MAX_LOCAL_FILES_PER_PROJECT = 160;
const MAX_SYMBOLS = 140;
const MAX_TAGS = 180;
const MAX_WORKSPACE_FILES = 80;
const MAX_PDF_EXTRACT = 24;
const CACHE_TTL_MS = 25_000;
const DISCOVERY_TTL_MS = 20_000;

const STOPWORDS = new Set(
  (
    "about above after again against also although always among another anything around because been before being below between both " +
    "cannot could doing done down during each either else every from further have having here into itself just like made make many " +
    "more most much must never only other ought over same should since some still such take than that their them then there these " +
    "they thing this those through under until very want well were what when where which while will with within without would your " +
    "yours yourself file files project projects task tasks note notes data json html href http https www com org net the and for " +
    "are but not you all can had her his its our out was one two use used using user users time date new now get got set run " +
    "true false null undefined const let var function return import export default class type interface async await string number " +
    "boolean object array record value values key keys item items list map index main src app apps lib package config read write " +
    "create update delete error result response request context state props component render style color background border width " +
    "height margin padding display flex none block inline auto hidden visible public private protected static final void"
  ).split(/\s+/),
);
const GENERIC_SYMBOLS = new Set(
  (
    "main index default constructor render init setup start stop run create update delete get set add remove read write " +
    "app config index page layout loading error route router provider context state props styles style test tests " +
    "json data string number boolean object true false null undefined any unknown void never"
  ).split(/\s+/),
);

type ParsedImport = { source: string; symbols: string[] };
type ParsedFile = {
  rel: string;
  abs: string;
  mtimeMs: number;
  size: number;
  type: "note" | "code";
  excerpt: string;
  tags: string[];
  wiki: string[];
  mdLinks: string[];
  imports: ParsedImport[];
  symbols: string[];
  terms: string[];
};

type LocalProject = { id: string; name: string; path: string; active: number };

function normalizeSlashes(value: string) {
  return value.replace(/\\/g, "/");
}

function shortHash(value: string) {
  return createHash("sha1").update(value).digest("hex").slice(0, 12);
}

function projectNameFromPath(root: string) {
  const normalized = root.replace(/[\\/]+$/, "");
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) || root;
}

function truncate(value: string, max: number) {
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function stripCodeFences(text: string) {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
}

function extractTags(content: string): string[] {
  const tags = new Set<string>();
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (frontmatter) {
    const inline = frontmatter[1].match(/^\s*tags\s*:\s*\[([^\]]*)\]/im);
    if (inline) {
      for (const raw of inline[1].split(",")) {
        const tag = raw.trim().replace(/^["']|["']$/g, "").replace(/^#/, "").toLowerCase();
        if (tag.length >= 2 && tag.length <= 32) tags.add(tag);
      }
    }
    const list = frontmatter[1].match(/^\s*tags\s*:\s*\r?\n((?:\s*-\s*.+\r?\n?)+)/im);
    if (list) {
      for (const line of list[1].split(/\r?\n/)) {
        const tag = line.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, "").replace(/^#/, "").toLowerCase();
        if (tag.length >= 2 && tag.length <= 32) tags.add(tag);
      }
    }
  }
  for (const match of stripCodeFences(content).matchAll(/(^|[\s(])#([A-Za-z0-9_\-/\u4e00-\u9fff]{2,30})/g)) {
    const tag = match[2].replace(/\/+$/, "").toLowerCase();
    if (/^[0-9a-f]{3,8}$/.test(tag)) continue;
    if (/^[a-z]+$/.test(tag) && tag.length <= 2) continue;
    tags.add(tag);
  }
  return [...tags].slice(0, 16);
}

function extractWikiLinks(content: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of stripCodeFences(content).matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
    const target = match[1].trim();
    const key = target.toLowerCase();
    if (!target || seen.has(key)) continue;
    seen.add(key);
    out.push(target);
    if (out.length >= 40) break;
  }
  return out;
}

function extractMarkdownLinks(content: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of stripCodeFences(content).matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    let target = match[1].trim();
    if (!target || target.startsWith("#") || /^[a-z]+:/i.test(target)) continue;
    target = target.split("#")[0];
    if (!target || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
    if (out.length >= 30) break;
  }
  return out;
}

function parseImportClause(clause: string): string[] {
  const symbols = new Set<string>();
  const braces = clause.match(/\{([^}]*)\}/);
  if (braces) {
    for (const part of braces[1].split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const alias = cleaned.split(/\s+as\s+/);
      const name = (alias[0] || "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) symbols.add(name);
    }
  }
  const namespace = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
  if (namespace) symbols.add(namespace[1]);
  const beforeFrom = clause.split("{")[0].replace(/,/g, " ").trim();
  for (const raw of beforeFrom.split(/\s+/)) {
    const name = raw.replace(/^type\s+/, "").trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name) && name !== "type" && name !== "from") symbols.add(name);
  }
  return [...symbols].slice(0, 24);
}

function extractImports(content: string, ext: string): ParsedImport[] {
  const imports: ParsedImport[] = [];
  const seen = new Set<string>();
  const add = (source: string, symbols: string[]) => {
    const cleaned = source.trim();
    if (!cleaned) return;
    const key = `${cleaned}|${symbols.join(",")}`;
    if (seen.has(key)) return;
    seen.add(key);
    imports.push({ source: cleaned, symbols });
  };
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
    for (const match of content.matchAll(/^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/gm)) {
      add(match[2], parseImportClause(match[1]));
    }
    for (const match of content.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) add(match[1], []);
    for (const match of content.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) add(match[1], []);
    for (const match of content.matchAll(/require\s*\(\s*["']([^"']+)["']\s*\)/g)) add(match[1], []);
  }
  if (ext === ".py") {
    for (const match of content.matchAll(/^\s*from\s+(\.+[\w.]*)\s+import\s+([^\n#]+)/gm)) {
      const dots = match[1].match(/^\.+/)?.[0].length ?? 0;
      const module = match[1].slice(dots).replace(/\./g, "/");
      const source = `${"../".repeat(Math.max(0, dots - 1))}${module}`;
      const symbols = match[2]
        .split(",")
        .map((part) => part.trim().split(/\s+as\s+/)[0])
        .filter((part) => /^[A-Za-z_]\w*$/.test(part));
      add(source, symbols.slice(0, 20));
    }
  }
  return imports.slice(0, 40);
}

function extractSymbols(content: string, ext: string): string[] {
  const symbols = new Set<string>();
  const add = (name: string | undefined) => {
    if (!name || name.length < 3 || name.length > 48) return;
    if (GENERIC_SYMBOLS.has(name.toLowerCase())) return;
    if (/^(_\w*|test|spec)$/i.test(name)) return;
    symbols.add(name);
  };
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
    for (const match of content.matchAll(
      /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    )) {
      add(match[1]);
    }
    for (const match of content.matchAll(/^(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Z][\w$]*)/gm)) add(match[1]);
  } else if (ext === ".py") {
    for (const match of content.matchAll(/^(?:async\s+)?def\s+([A-Za-z_]\w*)|^class\s+([A-Za-z_]\w*)/gm)) {
      add(match[1] || match[2]);
    }
  } else if (ext === ".go") {
    for (const match of content.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)|^type\s+([A-Z]\w*)/gm)) add(match[1] || match[2]);
  } else if (ext === ".rs") {
    for (const match of content.matchAll(/^(?:pub(?:\([^)]*\))?\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/gm)) add(match[1]);
  } else if ([".java", ".kt", ".kts", ".cs", ".swift", ".dart"].includes(ext)) {
    for (const match of content.matchAll(
      /^\s*(?:(?:public|private|protected|internal|open|final|abstract|data|sealed|static)\s+)*(?:class|interface|enum|record|struct|object)\s+([A-Z]\w*)/gm,
    )) {
      add(match[1]);
    }
  }
  return [...symbols].slice(0, 24);
}

function extractTerms(content: string): string[] {
  const text = stripCodeFences(content).slice(0, 8000);
  const counts = new Map<string, number>();
  const push = (raw: string, weight = 1) => {
    const term = raw.toLowerCase();
    if (term.length < 2 || term.length > 24) return;
    if (STOPWORDS.has(term)) return;
    if (/^\d+$/.test(term)) return;
    counts.set(term, (counts.get(term) ?? 0) + weight);
  };
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_-]{3,23}/g)) push(match[0]);
  for (const match of text.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
    const run = match[0];
    if (run.length <= 4) push(run, 2);
    else {
      for (let index = 0; index < run.length - 1; index += 1) {
        push(run.slice(index, index + 2), 1);
        if (index < run.length - 2) push(run.slice(index, index + 3), 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .map(([term]) => term)
    .slice(0, 80);
}

function parseContent(rel: string, content: string, meta: { abs: string; mtimeMs: number; size: number }): ParsedFile {
  const ext = extname(rel).toLowerCase();
  const type = NOTE_EXTS.has(ext) ? "note" : "code";
  const tags = extractTags(content);
  return {
    rel,
    abs: meta.abs,
    mtimeMs: meta.mtimeMs,
    size: meta.size,
    type,
    excerpt: truncate(content, 700),
    tags,
    wiki: type === "note" || ext === ".mdx" ? extractWikiLinks(content) : [],
    mdLinks: type === "note" ? extractMarkdownLinks(content) : [],
    imports: extractImports(content, ext),
    symbols: extractSymbols(content, ext),
    terms: extractTerms(content),
  };
}

async function walkProject(root: string, maxFiles: number) {
  const out: { rel: string; abs: string; mtimeMs: number; size: number }[] = [];
  const queue: { abs: string; rel: string; depth: number }[] = [{ abs: root, rel: "", depth: 0 }];
  while (queue.length && out.length < maxFiles) {
    const dir = queue.shift()!;
    if (dir.depth > 6) continue;
    let entries;
    try {
      entries = await readdir(dir.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      const abs = join(dir.abs, entry.name);
      const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name)) queue.push({ abs, rel, depth: dir.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (IGNORE_FILES.has(entry.name)) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!TEXT_EXTS.has(ext)) continue;
      let info;
      try {
        info = await stat(abs);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) continue;
      out.push({ rel, abs, mtimeMs: info.mtimeMs, size: info.size });
    }
  }
  return out;
}

function resolveRelativeFile(
  fromRel: string,
  source: string,
  files: Map<string, ParsedFile>,
  projectFiles: Map<string, ParsedFile>,
) {
  if (!source.startsWith(".")) return undefined;
  const normalized = normalizeSlashes(join(normalizeSlashes(fromRel), "..", source));
  const clean = normalized.replace(/^\.\//, "");
  const candidates = [clean];
  const ext = extname(clean);
  if (!ext) {
    for (const suffix of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".mdx", ".py", ".vue", ".svelte"]) {
      candidates.push(`${clean}${suffix}`);
      candidates.push(`${clean}/index${suffix}`);
    }
  }
  for (const candidate of candidates) {
    const key = normalizeSlashes(candidate).replace(/\/+/g, "/");
    const found = projectFiles.get(key.toLowerCase());
    if (found) return found;
    const loose = files.get(key.toLowerCase());
    if (loose) return loose;
  }
  return undefined;
}

type LocalSource = { project: KnowledgeProject; files: ParsedFile[] };

export function buildLocalProjectGraph(sources: LocalSource[]): { nodes: KnowledgeNode[]; links: KnowledgeLink[] } {
  const nodes = new Map<string, KnowledgeNode>();
  const links: KnowledgeLink[] = [];
  const linkKeys = new Set<string>();
  const addNode = (node: KnowledgeNode) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
    return nodes.get(node.id)!;
  };
  const addLink = (source: string, target: string, kind: KnowledgeLinkKind) => {
    if (!source || !target || source === target) return;
    const key = `${source}\u0000${kind}\u0000${target}`;
    if (linkKeys.has(key)) return;
    linkKeys.add(key);
    links.push({ source, target, kind });
  };

  const allFiles = new Map<string, ParsedFile>();
  const projectFiles = new Map<string, Map<string, ParsedFile>>();
  const byRel = new Map<string, ParsedFile>();
  const byBase = new Map<string, string[]>();
  for (const source of sources) {
    addNode({
      id: source.project.id,
      type: "project",
      label: source.project.name,
      project: source.project.id,
      path: source.project.path,
      detail: source.project.description,
      meta: { kind: "local" },
    });
    const map = new Map<string, ParsedFile>();
    for (const file of source.files) {
      map.set(normalizeSlashes(file.rel).toLowerCase(), file);
      projectFiles.set(source.project.id, map);
      byRel.set(`${source.project.id}:${normalizeSlashes(file.rel).toLowerCase()}`, file);
      const base = basename(file.rel).toLowerCase();
      const list = byBase.get(base) ?? [];
      const id = `file:${source.project.id}:${normalizeSlashes(file.rel)}`;
      if (!list.includes(id)) list.push(id);
      byBase.set(base, list);
      if (!allFiles.has(id)) allFiles.set(id, file);
      const ext = extname(file.rel).toLowerCase();
      addNode({
        id,
        type: file.type,
        label: basename(file.rel),
        project: source.project.id,
        path: normalizeSlashes(file.rel),
        detail: file.excerpt,
        meta: {
          ext: ext || "text",
          size: file.size,
        },
      });
      addLink(source.project.id, id, "contains");
    }
  }

  const declared = new Map<string, Set<string>>();
  const imported = new Map<string, Set<string>>();
  const ensureTag = (raw: string) => {
    const tag = raw.trim().toLowerCase();
    const id = `tag:${tag}`;
    addNode({ id, type: "tag", label: `#${tag}`, meta: { kind: "tag" } });
    return id;
  };

  for (const source of sources) {
    const filesById = new Map<string, ParsedFile>();
    for (const file of source.files) {
      filesById.set(`file:${source.project.id}:${normalizeSlashes(file.rel)}`, file);
    }
    const own = projectFiles.get(source.project.id) ?? new Map<string, ParsedFile>();
    for (const [fileId, file] of filesById) {
      for (const tag of file.tags) addLink(fileId, ensureTag(tag), "tag");
      for (const wiki of file.wiki) {
        const targetBase = basename(wiki).toLowerCase();
        const candidates = byBase.get(targetBase) ?? byBase.get(`${targetBase}.md`) ?? [];
        const targetId =
          candidates.find((candidate) => candidate.startsWith(`file:${source.project.id}:`)) ?? candidates[0];
        if (targetId) {
          addLink(fileId, targetId, "wiki");
        } else if (nodes.size < 1400) {
          const ghostId = `ghost:${targetBase}`;
          addNode({ id: ghostId, type: "note", label: wiki.replace(/\.md$/i, ""), ghost: true });
          addLink(fileId, ghostId, "wiki");
        }
      }
      for (const target of file.mdLinks) {
        const resolved = resolveRelativeFile(file.rel, target.startsWith(".") ? target : `./${target}`, allFiles, own);
        if (resolved) {
          const targetId = `file:${source.project.id}:${normalizeSlashes(resolved.rel)}`;
          addLink(fileId, targetId, "references");
        } else if (!target.startsWith(".")) {
          const candidates = byBase.get(basename(target).toLowerCase()) ?? [];
          const other = candidates.find((candidate) => candidate !== fileId);
          if (other) addLink(fileId, other, "references");
        }
      }
      for (const entry of file.imports) {
        const resolved = resolveRelativeFile(file.rel, entry.source, allFiles, own);
        if (resolved) {
          const targetId = `file:${source.project.id}:${normalizeSlashes(resolved.rel)}`;
          addLink(fileId, targetId, "import");
        }
        for (const symbol of entry.symbols) {
          const set = imported.get(symbol) ?? new Set<string>();
          set.add(fileId);
          imported.set(symbol, set);
        }
      }
      for (const symbol of file.symbols) {
        const set = declared.get(symbol) ?? new Set<string>();
        set.add(fileId);
        declared.set(symbol, set);
      }
    }
  }

  const symbolScores = [...new Set([...declared.keys(), ...imported.keys()])]
    .map((name) => {
      const decl = declared.get(name)?.size ?? 0;
      const imp = imported.get(name)?.size ?? 0;
      return { name, decl, imp, score: decl * 2 + imp };
    })
    .filter((entry) => entry.decl > 0 && (entry.imp > 0 || entry.decl > 1))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, MAX_SYMBOLS);
  for (const entry of symbolScores) {
    if (!/^[A-Za-z_$][\w$]*$/.test(entry.name)) continue;
    const id = `symbol:${entry.name}`;
    const projectCounts = new Map<string, number>();
    for (const fileId of declared.get(entry.name) ?? []) {
      const project = nodes.get(fileId)?.project;
      if (project) projectCounts.set(project, (projectCounts.get(project) ?? 0) + 1);
    }
    const project = [...projectCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    addNode({
      id,
      type: "symbol",
      label: entry.name,
      ...(project ? { project } : {}),
      meta: { references: entry.decl + entry.imp },
    });
    for (const fileId of declared.get(entry.name) ?? []) addLink(fileId, id, "symbol");
    for (const fileId of imported.get(entry.name) ?? []) addLink(fileId, id, "symbol");
  }

  return { nodes: [...nodes.values()], links };
}

function slugProject(raw: string | undefined) {
  const value = raw?.trim();
  return value || "workspace";
}

function projectIdFor(raw: string | undefined) {
  const name = slugProject(raw);
  return `ws-project:${shortHash(name.toLowerCase())}`;
}

type WorkspaceEntity = {
  node: KnowledgeNode;
  text: string;
};

export interface WorkspaceRecords {
  tasks: AgentTask[];
  goals: Goal[];
  ideas: Idea[];
  memories: AgentMemory[];
  artifacts: AgentArtifact[];
  files: Artifact[];
  fileTexts: Map<string, string>;
  mails: Mail[];
  events: CalendarEvent[];
  browsers: BrowserSession[];
  messages: { role?: string; text: string }[];
}

export function buildWorkspaceGraph(records: WorkspaceRecords): { nodes: KnowledgeNode[]; links: KnowledgeLink[] } {
  const nodes = new Map<string, KnowledgeNode>();
  const links: KnowledgeLink[] = [];
  const linkKeys = new Set<string>();
  const entities: WorkspaceEntity[] = [];
  const addNode = (node: KnowledgeNode) => {
    const existing = nodes.get(node.id);
    if (existing) return existing;
    nodes.set(node.id, node);
    return node;
  };
  const addLink = (source: string, target: string, kind: KnowledgeLinkKind) => {
    if (!source || !target || source === target) return;
    const key = `${source}\u0000${kind}\u0000${target}`;
    if (linkKeys.has(key)) return;
    linkKeys.add(key);
    links.push({ source, target, kind });
  };
  const ensureWorkspaceProject = (raw?: string) => {
    const name = slugProject(raw);
    const id = projectIdFor(raw);
    addNode({
      id,
      type: "project",
      label: name,
      project: id,
      meta: { kind: "workspace" },
    });
    return id;
  };
  const ensureTag = (raw: string) => {
    const tag = raw.trim().toLowerCase();
    const id = `tag:${tag}`;
    addNode({ id, type: "tag", label: `#${tag}`, meta: { kind: "tag" } });
    return id;
  };
  const addEntity = (node: KnowledgeNode, text: string) => {
    const project = node.project ?? ensureWorkspaceProject();
    node.project = project;
    addNode(node);
    addLink(project, node.id, "contains");
    for (const tag of extractTags(text)) addLink(node.id, ensureTag(tag), "tag");
    entities.push({ node, text });
  };

  const taskProject = new Map<string, string>();
  for (const task of records.tasks) {
    const rawProject =
      (typeof task.input?.project === "string" && task.input.project) ||
      (typeof task.input?.mdhub_project === "string" && task.input.mdhub_project) ||
      undefined;
    const project = ensureWorkspaceProject(rawProject);
    taskProject.set(task.id, project);
    const text = `${task.title}\n${task.prompt}\n${task.result ?? ""}\n${task.question ?? ""}`;
    addEntity(
      {
        id: `task:${task.id}`,
        type: "task",
        label: task.title || truncate(task.prompt, 60),
        project,
        detail: truncate(task.result || task.prompt, 500),
        meta: {
          status: task.status,
          kind: task.kind,
          updatedAt: task.updatedAt,
          createdAt: task.createdAt,
        },
      },
      text,
    );
    if (task.goalId) addLink(`task:${task.id}`, `goal:${task.goalId}`, "goal");
    for (const artifactId of task.artifactIds ?? []) {
      addLink(`task:${task.id}`, `artifact:${artifactId}`, "contains");
    }
    for (const evidence of task.evidence ?? []) {
      const haystack = `${evidence.title} ${evidence.excerpt} ${evidence.url ?? ""}`.toLowerCase();
      for (const entity of entities) {
        if (entity.node.id === `task:${task.id}`) continue;
        const label = entity.node.label.toLowerCase();
        if (label.length >= 3 && haystack.includes(label)) {
          addLink(`task:${task.id}`, entity.node.id, "evidence");
        }
      }
    }
  }

  for (const goal of records.goals) {
    const project = ensureWorkspaceProject();
    addEntity(
      {
        id: `goal:${goal.id}`,
        type: "goal",
        label: goal.title,
        project,
        detail: truncate(goal.description, 400),
        meta: {
          status: goal.status,
          category: goal.category,
          createdAt: goal.createdAt,
        },
      },
      `${goal.title}\n${goal.description}\n${goal.category}\n${(goal.milestones ?? [])
        .map((milestone) => milestone.title)
        .join(" ")}`,
    );
  }

  for (const idea of records.ideas) {
    const project = ensureWorkspaceProject();
    addEntity(
      {
        id: `idea:${idea.id}`,
        type: "idea",
        label: idea.title,
        project,
        detail: truncate(idea.reason || idea.prompt, 350),
        meta: { status: idea.status, kind: idea.kind, createdAt: idea.createdAt },
      },
      `${idea.title}\n${idea.reason}\n${idea.prompt}`,
    );
    if (idea.taskId) addLink(`idea:${idea.id}`, `task:${idea.taskId}`, "task");
  }

  for (const memory of records.memories.slice(-120)) {
    const project = ensureWorkspaceProject();
    addEntity(
      {
        id: `memory:${memory.id}`,
        type: "memory",
        label: truncate(memory.text, 70),
        project,
        detail: truncate(memory.text, 600),
        meta: { source: memory.source, createdAt: memory.createdAt },
      },
      memory.text,
    );
  }

  for (const artifact of records.artifacts.slice(-80)) {
    const project = taskProject.get(artifact.taskId) ?? ensureWorkspaceProject();
    addEntity(
      {
        id: `artifact:${artifact.id}`,
        type: "artifact",
        label: artifact.title,
        project,
        detail: truncate(artifact.summary, 500),
        meta: { kind: artifact.kind, taskId: artifact.taskId, createdAt: artifact.createdAt },
      },
      `${artifact.title}\n${artifact.summary}\n${JSON.stringify(artifact.data ?? {}).slice(0, 2000)}`,
    );
    addLink(`task:${artifact.taskId}`, `artifact:${artifact.id}`, "contains");
  }

  for (const file of records.files.slice(0, MAX_WORKSPACE_FILES)) {
    const project = ensureWorkspaceProject(
      typeof (file as Artifact & { project?: string }).project === "string"
        ? (file as Artifact & { project?: string }).project
        : undefined,
    );
    const text = records.fileTexts.get(file.id) ?? "";
    const isNote = /\.(md|mdx|txt)$/i.test(file.name);
    addEntity(
      {
        id: `file:${file.id}`,
        type: isNote ? "note" : "file",
        label: file.name,
        project,
        path: file.name,
        detail: truncate(text || `${file.mimeType} · ${file.size} bytes`, 600),
        meta: {
          fileId: file.id,
          mime: file.mimeType,
          size: file.size,
          pageCount: file.pageCount || undefined,
          createdAt: file.createdAt,
          source: file.source,
        },
      },
      `${file.name}\n${text}`,
    );
    for (const match of text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
      const target = match[1].trim().toLowerCase();
      for (const entity of entities) {
        if (entity.node.id.startsWith("file:") || entity.node.id.startsWith("note:")) continue;
        if (entity.node.label.toLowerCase() === target) addLink(`file:${file.id}`, entity.node.id, "wiki");
      }
    }
  }

  const mailNodes: Mail[] = [...records.mails]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, 36);
  for (const mail of mailNodes) {
    const project = ensureWorkspaceProject();
    addEntity(
      {
        id: `mail:${mail.id}`,
        type: "mail",
        label: mail.subject || "(no subject)",
        project,
        detail: truncate(`${mail.sender || mail.from}: ${mail.body || ""}`, 350),
        meta: { from: mail.from, date: mail.date, unread: mail.unread },
      },
      `${mail.subject}\n${mail.body}\n${mail.sender}`,
    );
    for (const attachmentId of mail.attachments ?? []) {
      if (nodes.has(`file:${attachmentId}`)) addLink(`mail:${mail.id}`, `file:${attachmentId}`, "contains");
    }
  }

  const eventNodes: CalendarEvent[] = [...records.events]
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
    .slice(0, 36);
  for (const event of eventNodes) {
    const project = ensureWorkspaceProject();
    addEntity(
      {
        id: `event:${event.id}`,
        type: "event",
        label: event.title,
        project,
        detail: truncate(`${event.start}${event.location ? ` · ${event.location}` : ""} ${event.description ?? ""}`, 300),
        meta: { start: event.start, end: event.end, allDay: event.allDay },
      },
      `${event.title}\n${event.description}\n${event.location}\n${(event.attendees ?? []).join(" ")}`,
    );
  }

  for (const browser of records.browsers.slice(-24)) {
    const project = ensureWorkspaceProject();
    addEntity(
      {
        id: `browser:${browser.id}`,
        type: "browser",
        label: browser.title || browser.url || "Browser session",
        project,
        detail: browser.url,
        meta: { status: browser.status, updatedAt: browser.updatedAt },
      },
      `${browser.title}\n${browser.url}`,
    );
  }

  if (records.messages.length) {
    const project = ensureWorkspaceProject();
    const latest = records.messages.slice(-36);
    const conversationId = "chat:default";
    addNode({
      id: conversationId,
      type: "chat",
      label: "Chat conversation",
      project,
      detail: truncate(
        latest
          .filter((message) => message.role === "user")
          .map((message) => message.text)
          .slice(-3)
          .join(" · "),
        400,
      ),
      meta: { messages: records.messages.length },
    });
    addLink(project, conversationId, "contains");
    latest.forEach((message, index) => {
      const id = `chat:default:${records.messages.length - latest.length + index}`;
      const text = message.text.trim();
      if (!text) return;
      addEntity(
        {
          id,
          type: "chat",
          label: truncate(text, 60),
          project,
          detail: truncate(text, 400),
          meta: { role: message.role || "message" },
        },
        text,
      );
      addLink(conversationId, id, "contains");
      addLink(id, project, "mentions");
    });
  }

  // Mention links: an entity's text mentioning another entity's distinctive title.
  const byLabel = new Map<string, string[]>();
  for (const entity of entities) {
    const label = entity.node.label.trim().toLowerCase();
    if (label.length < 3 || STOPWORDS.has(label)) continue;
    const list = byLabel.get(label) ?? [];
    list.push(entity.node.id);
    byLabel.set(label, list);
  }
  const mentionCandidates = [...byLabel.entries()].filter(([, ids]) => ids.length > 0).slice(0, 400);
  for (const entity of entities) {
    if (entity.node.type === "chat") continue;
    const haystack = entity.text.slice(0, 6000).toLowerCase();
    let added = 0;
    for (const [label, ids] of mentionCandidates) {
      if (added >= 8) break;
      if (!haystack.includes(label)) continue;
      for (const targetId of ids) {
        if (targetId === entity.node.id) continue;
        const target = nodes.get(targetId);
        if (!target) continue;
        // Avoid self-referential title matches and overly generic labels.
        if (entity.node.label.toLowerCase().includes(label)) continue;
        addLink(entity.node.id, targetId, "mentions");
        added += 1;
        if (added >= 8) break;
      }
    }
  }

  // Semantic concept nodes from terms shared by at least two different entities.
  const termEntities = new Map<string, Set<string>>();
  for (const entity of entities) {
    if (entity.node.type === "chat" && entity.node.id !== "chat:default") continue;
    const text = `${entity.node.label} ${entity.node.detail ?? ""} ${entity.text}`.slice(0, 6000);
    const terms = new Set(extractTerms(text));
    for (const term of terms) {
      if (term.length < 2) continue;
      const set = termEntities.get(term) ?? new Set<string>();
      set.add(entity.node.id);
      termEntities.set(term, set);
    }
  }
  const conceptTerms = [...termEntities.entries()]
    .map(([term, ids]) => ({ term, ids, df: ids.size }))
    .filter((entry) => entry.df >= 2 && entry.df <= 12 && entry.term.length >= 2)
    .sort((a, b) => b.df - a.df || b.term.length - a.term.length)
    .slice(0, 36);
  for (const concept of conceptTerms) {
    const id = `concept:${concept.term}`;
    addNode({
      id,
      type: "concept",
      label: concept.term,
      meta: { references: concept.df },
    });
    for (const entityId of concept.ids) addLink(entityId, id, "related");
  }

  return { nodes: [...nodes.values()], links };
}

type LocalIndexEntry = {
  root: string;
  name: string;
  files: Map<string, ParsedFile>;
  lastSeen: number;
};

type DiscoveryCache = { at: number; projects: LocalProject[] };
type OwnerGraphCache = { at: number; graph: KnowledgeGraph };

function localStateDirs() {
  const home = homedir();
  const dirs = new Set<string>();
  if (process.env.XDG_STATE_HOME) dirs.add(join(process.env.XDG_STATE_HOME, "hypercode"));
  if (process.env.XDG_STATE_HOME) dirs.add(join(process.env.XDG_STATE_HOME, "opencode"));
  dirs.add(join(home, ".local", "state", "hypercode"));
  dirs.add(join(home, ".local", "state", "opencode"));
  if (process.platform === "darwin") {
    dirs.add(join(home, "Library", "Application Support", "hypercode"));
  }
  return [...dirs];
}

function isUnsafeProjectRoot(root: string) {
  const normalized = resolve(root).toLowerCase();
  const home = resolve(homedir()).toLowerCase();
  const rootDrive = process.platform === "win32" ? normalized.slice(0, 3) : "/";
  if (normalized === rootDrive || normalized === home) return true;
  if (process.platform === "win32") {
    const systemRoot = resolve(process.env.SystemRoot || "C:\\Windows").toLowerCase();
    if (normalized === systemRoot || normalized.startsWith(`${systemRoot}${sep}`)) return true;
    if (/^[a-z]:\\(program files|program files \(x86\)|users\\[^\\]+\\appdata)(\\|$)/i.test(normalized)) return true;
  }
  return false;
}

export class KnowledgeService {
  private localIndex = new Map<string, LocalIndexEntry>();
  private discoveryCache?: DiscoveryCache;
  private ownerCache = new Map<string, OwnerGraphCache>();

  constructor(
    private readonly db: Store,
    private readonly files: Files,
    private readonly config: Config,
  ) {}

  private get localEnabled() {
    return this.config.mode === "live" && Boolean(this.config.desktopLaunchToken || process.env.KNOWLEDGE_LOCAL_PROJECTS === "1");
  }

  private async discoverLocalProjects(): Promise<LocalProject[]> {
    if (!this.localEnabled) return [];
    const now = Date.now();
    if (this.discoveryCache && now - this.discoveryCache.at < DISCOVERY_TTL_MS) {
      return this.discoveryCache.projects;
    }
    const urls = new Map<string, { url: string; authorization?: string }>();
    for (const dir of localStateDirs()) {
      let names: string[] = [];
      try {
        names = (await readdir(dir)).filter((name) => /^service.*\.json$/i.test(name));
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          const raw = JSON.parse(await readFile(join(dir, name), "utf8")) as {
            url?: string;
            port?: number;
            password?: string;
          };
          const url = raw.url || (raw.port ? `http://127.0.0.1:${raw.port}` : undefined);
          if (!url) continue;
          const parsed = new URL(url);
          if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) continue;
          urls.set(parsed.origin, {
            url: url.replace(/\/+$/, ""),
            ...(raw.password
              ? { authorization: `Basic ${Buffer.from(`opencode:${raw.password}`).toString("base64")}` }
              : {}),
          });
        } catch {
          // Ignore stale or partially written discovery files.
        }
      }
    }
    const projects = new Map<string, LocalProject>();
    for (const endpoint of urls.values()) {
      try {
        const response = await fetch(`${endpoint.url}/api/project`, {
          ...(endpoint.authorization ? { headers: { Authorization: endpoint.authorization } } : {}),
          signal: AbortSignal.timeout(1800),
        });
        if (!response.ok) continue;
        const list = (await response.json()) as {
          canonical?: unknown;
          sandboxes?: unknown;
          time?: { active?: unknown; updated?: unknown };
        }[];
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (typeof entry.canonical !== "string" || !isAbsolute(entry.canonical)) continue;
          const root = resolve(entry.canonical);
          if (isUnsafeProjectRoot(root)) continue;
          if (!existsSync(root)) continue;
          try {
            if (!statSync(root).isDirectory()) continue;
          } catch {
            continue;
          }
          const key = root.toLowerCase();
          const active = Number(entry.time?.active ?? entry.time?.updated ?? 0) || 0;
          const existing = projects.get(key);
          if (!existing || active > existing.active) {
            projects.set(key, {
              id: `local:${shortHash(key)}`,
              name: projectNameFromPath(root),
              path: root,
              active,
            });
          }
        }
      } catch {
        // Local HyperCode may not be running; other projects remain usable.
      }
    }
    const sorted = [...projects.values()]
      .sort((a, b) => b.active - a.active || a.name.localeCompare(b.name))
      .slice(0, MAX_LOCAL_PROJECTS);
    this.discoveryCache = {
      at: now,
      projects: sorted.length ? sorted : (this.discoveryCache?.projects ?? []),
    };
    return this.discoveryCache.projects;
  }

  private async scanLocalProjects(owner: string, refresh: boolean): Promise<LocalSource[]> {
    const discovered = await this.discoverLocalProjects();
    if (!discovered.length) return [];
    const now = Date.now();
    const perProject = Math.max(
      40,
      Math.min(MAX_LOCAL_FILES_PER_PROJECT, Math.floor(MAX_LOCAL_FILES / discovered.length)),
    );
    const sources: LocalSource[] = [];
    const seenRoots = new Set<string>();
    for (const project of discovered) {
      seenRoots.add(project.path.toLowerCase());
      let entry = this.localIndex.get(project.path.toLowerCase());
      if (!entry) {
        entry = { root: project.path, name: project.name, files: new Map(), lastSeen: now };
        this.localIndex.set(project.path.toLowerCase(), entry);
      }
      entry.lastSeen = now;
      const entries = await walkProject(project.path, perProject);
      const next = new Map<string, ParsedFile>();
      const changed = entries.filter((file) => {
        const cached = entry.files.get(file.rel.toLowerCase());
        return refresh || !cached || cached.mtimeMs !== file.mtimeMs || cached.size !== file.size;
      });
      for (let start = 0; start < changed.length; start += 16) {
        const batch = changed.slice(start, start + 16);
        const parsed = await Promise.all(
          batch.map(async (file) => {
            try {
              const content = await readFile(file.abs, "utf8");
              if (!content || content.includes("\u0000")) return undefined;
              return parseContent(file.rel, content, { abs: file.abs, mtimeMs: file.mtimeMs, size: file.size });
            } catch {
              return undefined;
            }
          }),
        );
        for (const file of parsed) {
          if (file) next.set(file.rel.toLowerCase(), file);
        }
      }
      for (const file of entries) {
        const key = file.rel.toLowerCase();
        if (next.has(key)) continue;
        const cached = entry.files.get(key);
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) next.set(key, cached);
      }
      entry.files = next;
      sources.push({
        project: {
          id: project.id,
          name: project.name,
          kind: "local",
          path: project.path,
          updatedAt: project.active ? new Date(project.active).toISOString() : undefined,
        },
        files: [...next.values()].sort((a, b) => a.rel.localeCompare(b.rel)),
      });
    }
    for (const [key, entry] of this.localIndex) {
      if (!seenRoots.has(key) && now - entry.lastSeen > 10 * 60_000) this.localIndex.delete(key);
    }
    // Keep per-owner file access scoped to the projects currently discovered.
    this.localRoots.set(owner, new Map(discovered.map((project) => [project.id, project.path])));
    if (this.localRoots.size > 200) {
      const oldest = this.localRoots.keys().next().value;
      if (oldest) this.localRoots.delete(oldest);
    }
    return sources;
  }

  private localRoots = new Map<string, Map<string, string>>();

  private async readWorkspaceFileText(owner: string, file: Artifact, pdfBudget: { remaining: number }) {
    const mime = (file.mimeType || "").toLowerCase();
    const name = file.name || "";
    const textLike =
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime === "application/xml" ||
      /\.(md|mdx|txt|json|csv|ya?ml|toml|log|ts|tsx|js|jsx|py|go|rs|html|css|sql|sh)$/i.test(name);
    const pdf = mime === "application/pdf" || /\.pdf$/i.test(name);
    if (!textLike && !pdf) return "";
    if (file.size > 10 * 1024 * 1024) return "";
    if (pdf && pdfBudget.remaining <= 0) return "";
    try {
      const bytes = await this.files.bytes(owner, file.id);
      if (pdf) {
        pdfBudget.remaining -= 1;
        const extracted = await extractPdfText(bytes);
        return extracted.text.slice(0, 20_000);
      }
      return new TextDecoder().decode(bytes).slice(0, 60_000);
    } catch {
      return "";
    }
  }

  async graph(owner: string, options: { refresh?: boolean } = {}): Promise<KnowledgeGraph> {
    const refresh = options.refresh === true;
    const cached = this.ownerCache.get(owner);
    if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.graph;
    }
    const [sources, base] = await Promise.all([this.scanLocalProjects(owner, refresh), this.buildWorkspace(owner)]);
    const local = buildLocalProjectGraph(sources);
    const nodes = new Map<string, KnowledgeNode>();
    const links: KnowledgeLink[] = [];
    const linkKeys = new Set<string>();
    const projects: KnowledgeProject[] = [];
    for (const source of sources) projects.push(source.project);
    for (const node of [...local.nodes, ...base.nodes]) nodes.set(node.id, node);
    for (const link of [...local.links, ...base.links]) {
      const key = `${link.source}\u0000${link.kind}\u0000${link.target}`;
      if (linkKeys.has(key)) continue;
      linkKeys.add(key);
      links.push(link);
    }
    for (const node of nodes.values()) {
      if (node.type === "project") {
        projects.push({
          id: node.id,
          name: node.label,
          kind: node.meta?.kind === "local" ? "local" : "workspace",
          path: node.path,
          description: node.detail,
        });
      }
    }
    const seenProjects = new Set<string>();
    const uniqueProjects = projects.filter((project) => {
      if (seenProjects.has(project.id)) return false;
      seenProjects.add(project.id);
      return true;
    });
    const degree = new Map<string, number>();
    for (const link of links) {
      degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
      degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
    }
    for (const node of nodes.values()) node.degree = degree.get(node.id) ?? 0;
    let truncated = false;
    let nodeList = [...nodes.values()];
    let linkList = links;
    if (nodeList.length > 2200 || linkList.length > 6000) {
      truncated = true;
      nodeList = nodeList.sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0) || a.label.localeCompare(b.label)).slice(0, 2200);
      const kept = new Set(nodeList.map((node) => node.id));
      linkList = links.filter((link) => kept.has(link.source) && kept.has(link.target)).slice(0, 6000);
    }
    const uniqueNodes = nodeList;
    const counts = uniqueNodes.reduce(
      (acc, node) => {
        if (node.type === "project") acc.projects += 1;
        else if (node.type === "file" || node.type === "note" || node.type === "code") acc.files += 1;
        else if (node.type === "symbol") acc.symbols += 1;
        else if (node.type === "tag" || node.type === "concept") acc.topics += 1;
        else if (["task", "goal", "idea", "memory", "chat", "mail", "event", "browser", "artifact"].includes(node.type))
          acc.entities += 1;
        if (node.type === "note") acc.notes += 1;
        return acc;
      },
      { projects: 0, files: 0, notes: 0, symbols: 0, topics: 0, entities: 0 },
    );
    const graph: KnowledgeGraph = {
      generatedAt: new Date().toISOString(),
      projects: uniqueProjects,
      nodes: uniqueNodes,
      links: linkList,
      stats: {
        projects: uniqueProjects.length,
        files: counts.files,
        notes: counts.notes,
        symbols: counts.symbols,
        topics: counts.topics,
        entities: counts.entities,
        links: linkList.length,
      },
      sources: [
        ...(sources.length ? ["local-projects"] : []),
        ...(base.nodes.length ? ["workspace"] : []),
      ],
      ...(truncated ? { truncated } : {}),
    };
    this.ownerCache.set(owner, { at: Date.now(), graph });
    if (this.ownerCache.size > 200) {
      const oldest = this.ownerCache.keys().next().value;
      if (oldest) this.ownerCache.delete(oldest);
    }
    return graph;
  }

  private async buildWorkspace(owner: string) {
    const [tasks, goals, ideas, memories, artifacts, fileRecords, mails, events, browsers, conversations] =
      await Promise.all([
        this.db.list<AgentTask>(owner, "tasks"),
        this.db.list<Goal>(owner, "goals"),
        this.db.list<Idea>(owner, "ideas"),
        this.db.list<AgentMemory>(owner, "memories"),
        this.db.list<AgentArtifact>(owner, "agent-artifacts"),
        this.files.records(owner),
        this.db.list<Mail>(owner, "mail"),
        this.db.list<CalendarEvent>(owner, "events"),
        this.db.list<BrowserSession>(owner, "browsers"),
        this.db.list<{ messages?: unknown[] }>(owner, "conversations"),
      ]);
    const fileTexts = new Map<string, string>();
    const pdfBudget = { remaining: MAX_PDF_EXTRACT };
    const filesToRead = fileRecords.slice(0, MAX_WORKSPACE_FILES);
    for (let start = 0; start < filesToRead.length; start += 6) {
      const batch = filesToRead.slice(start, start + 6);
      const texts = await Promise.all(
        batch.map((file) => this.readWorkspaceFileText(owner, file, pdfBudget)),
      );
      batch.forEach((file, index) => {
        if (texts[index]) fileTexts.set(file.id, texts[index]);
      });
    }
    const messages: { role?: string; text: string }[] = [];
    for (const raw of conversations.flatMap((item) => item.messages ?? [])) {
      if (!raw || typeof raw !== "object") continue;
      const message = raw as { role?: string; content?: unknown };
      const content = message.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((part) => {
                  if (typeof part === "string") return part;
                  if (part && typeof part === "object" && "text" in part) return String((part as { text?: unknown }).text ?? "");
                  return "";
                })
                .filter(Boolean)
                .join("\n")
            : "";
      const cleaned = text.trim();
      if (!cleaned) continue;
      messages.push({ role: message.role, text: cleaned });
    }
    return buildWorkspaceGraph({
      tasks,
      goals,
      ideas,
      memories,
      artifacts,
      files: fileRecords,
      fileTexts,
      mails,
      events,
      browsers,
      messages,
    });
  }

  async readFile(owner: string, input: { project?: string; path?: string; fileId?: string }) {
    if (input.fileId) {
      const file = await this.files.get(owner, input.fileId);
      const text = await this.readWorkspaceFileText(owner, file, { remaining: MAX_PDF_EXTRACT });
      if (!text) throw new AppError("This file has no previewable text.", 422);
      return {
        name: file.name,
        content: text.slice(0, 60_000),
        truncated: text.length > 60_000,
        size: text.length,
        kind: "workspace" as const,
      };
    }
    if (!this.localEnabled) throw new AppError("Local project files are not available on this server.", 404);
    const projectId = input.project;
    const rel = input.path;
    if (!projectId || !rel) throw new AppError("Project and path are required.", 400);
    let roots = this.localRoots.get(owner)?.get(projectId);
    if (!roots) {
      await this.scanLocalProjects(owner, false);
      roots = this.localRoots.get(owner)?.get(projectId);
    }
    if (!roots) throw new AppError("Project not found.", 404);
    const abs = resolve(roots, rel);
    const normalizedRoot = resolve(roots);
    const inside = process.platform === "win32"
      ? abs.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}${sep}`)
      : abs.startsWith(`${normalizedRoot}${sep}`);
    if (!inside) throw new AppError("Path is outside the project.", 400);
    const ext = extname(abs).toLowerCase();
    if (!TEXT_EXTS.has(ext)) throw new AppError("This file type cannot be previewed as text.", 422);
    let info;
    try {
      info = await stat(abs);
    } catch {
      throw new AppError("File not found.", 404);
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new AppError("File is too large to preview.", 413);
    const content = await readFile(abs, "utf8");
    return {
      name: basename(abs),
      content,
      truncated: false,
      size: content.length,
      kind: "local" as const,
      path: relative(normalizedRoot, abs).replace(/\\/g, "/"),
    };
  }
}

export const __test = { parseContent, extractTags, extractImports, extractSymbols, extractTerms, resolveRelativeFile };
