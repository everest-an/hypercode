import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import type { Workspace } from "../../../packages/domain/src";
import type { AgentWorkspace } from "../../../packages/domain/src/agent";
import type { ComposerSettings } from "../../../packages/domain/src/composer";
import type { QueuedMessage } from "./conversation-queue";
import { readWebCache, writeWebCache } from "./web-storage";

/**
 * A small, versioned local cache. It is deliberately scoped by workspace URL
 * and contains only data the app already showed: the last workspace snapshot,
 * the last messages per thread, and queued messages that have not been sent.
 *
 * The server remains the source of truth. This cache is what makes opening the
 * app fast and keeps history readable while the workspace is unreachable.
 */
interface StoredComposer extends ComposerSettings {
  autoDefault?: boolean;
}

interface CacheFile {
  version: 1;
  savedAt: string;
  workspace?: Workspace;
  agentWorkspace?: AgentWorkspace;
  conversations: Record<string, unknown[]>;
  outboxes: Record<string, QueuedMessage[]>;
  composer?: StoredComposer;
}

const memory = new Map<string, CacheFile>();
const writes = new Map<string, Promise<void>>();

function hash(value: string) {
  let result = 0;
  for (let index = 0; index < value.length; index += 1) {
    result = (result * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(result).toString(36);
}

function storageKey(url: string) {
  return `hypercode.cache.v1.${hash(url)}`;
}

function empty(): CacheFile {
  return {
    version: 1,
    savedAt: new Date(0).toISOString(),
    conversations: {},
    outboxes: {},
  };
}

async function directory() {
  if (!FileSystem.documentDirectory) throw new Error("Local storage is unavailable");
  return `${FileSystem.documentDirectory}hypercode-cache`;
}

async function pathFor(url: string) {
  return `${await directory()}/${hash(url)}.json`;
}

async function read(url: string): Promise<CacheFile> {
  const cached = memory.get(url);
  if (cached) return cached;
  try {
    const stored =
      Platform.OS === "web"
        ? await readWebCache(storageKey(url))
        : JSON.parse(await FileSystem.readAsStringAsync(await pathFor(url)));
    if (!stored || typeof stored !== "object") return empty();
    const parsed = stored as Partial<CacheFile>;
    const value: CacheFile = {
      version: 1,
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : new Date(0).toISOString(),
      ...(parsed.workspace ? { workspace: parsed.workspace as Workspace } : {}),
      ...(parsed.agentWorkspace
        ? { agentWorkspace: parsed.agentWorkspace as AgentWorkspace }
        : {}),
      conversations:
        parsed.conversations && typeof parsed.conversations === "object"
          ? (parsed.conversations as Record<string, unknown[]>)
          : {},
      outboxes:
        parsed.outboxes && typeof parsed.outboxes === "object"
          ? (parsed.outboxes as Record<string, QueuedMessage[]>)
          : {},
      ...(parsed.composer && typeof parsed.composer === "object"
        ? { composer: parsed.composer as StoredComposer }
        : {}),
    };
    memory.set(url, value);
    return value;
  } catch {
    return empty();
  }
}

function write(url: string, value: CacheFile) {
  value.version = 1;
  value.savedAt = new Date().toISOString();
  memory.set(url, value);
  const previous = writes.get(url) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      if (Platform.OS === "web") {
        await writeWebCache(storageKey(url), value);
        return;
      }
      const raw = JSON.stringify(value);
      const folder = await directory();
      await FileSystem.makeDirectoryAsync(folder, { intermediates: true });
      await FileSystem.writeAsStringAsync(await pathFor(url), raw);
    });
  writes.set(url, next);
  return next;
}

export async function loadLocalWorkspace(url: string): Promise<Workspace | undefined> {
  return (await read(url)).workspace;
}

export async function saveLocalWorkspace(url: string, workspace: Workspace) {
  const value = await read(url);
  value.workspace = workspace;
  return write(url, value);
}

export async function loadLocalAgentWorkspace(url: string): Promise<AgentWorkspace | undefined> {
  return (await read(url)).agentWorkspace;
}

export async function saveLocalAgentWorkspace(url: string, agentWorkspace: AgentWorkspace) {
  const value = await read(url);
  value.agentWorkspace = agentWorkspace;
  return write(url, value);
}

export async function loadLocalConversation(url: string, threadId: string): Promise<unknown[]> {
  return (await read(url)).conversations[threadId] ?? [];
}

export interface LocalConversationSummary {
  id: string;
  title?: string;
}

/** Cached side conversations for the local-threads mode (cloud). */
export async function listLocalConversations(url: string): Promise<LocalConversationSummary[]> {
  const value = await read(url);
  const items: LocalConversationSummary[] = [];
  for (const [id, rawMessages] of Object.entries(value.conversations)) {
    if (id === "local-main" || !Array.isArray(rawMessages) || !rawMessages.length) continue;
    let title: string | undefined;
    for (const raw of rawMessages) {
      if (!raw || typeof raw !== "object") continue;
      const message = raw as { role?: unknown; content?: unknown };
      if (message.role !== "user" || typeof message.content !== "string") continue;
      const text = message.content.trim().replace(/\s+/g, " ");
      if (!text) continue;
      title = text.slice(0, 48);
      break;
    }
    items.push({ id, ...(title ? { title } : {}) });
  }
  return items;
}

export async function deleteLocalConversation(url: string, threadId: string) {
  const value = await read(url);
  delete value.conversations[threadId];
  delete value.outboxes[threadId];
  return write(url, value);
}

export async function saveLocalConversation(
  url: string,
  threadId: string,
  messages: unknown[],
) {
  const value = await read(url);
  const threads = Object.keys(value.conversations);
  if (!threads.includes(threadId) && threads.length >= 20) {
    // Keep the cache bounded: drop the oldest insertion, not the active thread.
    delete value.conversations[threads[0] ?? ""];
  }
  value.conversations[threadId] = messages.slice(-200);
  return write(url, value);
}

export async function loadComposerSettings(url: string): Promise<ComposerSettings | undefined> {
  const composer = (await read(url)).composer;
  if (!composer) return undefined;
  // One-time migration: older builds persisted the default "balanced" choice
  // automatically, so treat that legacy value as the new "auto" default once.
  if (!composer.autoDefault && composer.thinking === "balanced") {
    return { ...composer, thinking: "auto" };
  }
  return composer;
}

export async function saveComposerSettings(url: string, composer: ComposerSettings) {
  const value = await read(url);
  value.composer = { ...composer, autoDefault: true };
  return write(url, value);
}

export async function loadLocalOutbox(
  url: string,
  threadId: string,
): Promise<QueuedMessage[]> {
  return (await read(url)).outboxes[threadId] ?? [];
}

export async function saveLocalOutbox(
  url: string,
  threadId: string,
  outbox: readonly QueuedMessage[],
) {
  const value = await read(url);
  value.outboxes[threadId] = outbox.slice(0, 50);
  return write(url, value);
}
