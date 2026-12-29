import { z } from "zod";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

export interface StoredConversation {
  id: string;
  messages: unknown[];
  title?: string;
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
}

export interface ConversationSummary {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}

const threadIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:-]+$/);

function parseThreadId(raw: unknown) {
  const parsed = threadIdSchema.safeParse(raw);
  if (!parsed.success) throw new AppError("Invalid conversation id", 400);
  return parsed.data;
}

function messageText(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const item = part as { type?: unknown; text?: unknown };
      return typeof item.text === "string" ? item.text : "";
    })
    .join(" ");
}

function deriveTitle(messages: unknown[]) {
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as { role?: unknown; content?: unknown };
    if (message.role !== "user") continue;
    const text = messageText(message.content).trim().replace(/\s+/g, " ");
    if (text) return text.slice(0, 80);
  }
  return undefined;
}

function publicRecord(record: StoredConversation): StoredConversation {
  return {
    id: record.id,
    messages: record.messages,
    ...(record.title ? { title: record.title } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.archived ? { archived: true } : {}),
  };
}

/** Per-owner, per-thread conversation persistence for local-threads cloud deployments. */
export class ConversationStore {
  constructor(private readonly db: Store) {}

  private async migrateLegacy(owner: string) {
    const legacy = await this.db.get<StoredConversation>(owner, "conversations", "default");
    if (!legacy) return;
    const existing = await this.db.get<StoredConversation>(owner, "conversations", "local-main");
    if (!existing) {
      const now = new Date().toISOString();
      await this.db.put<StoredConversation>(owner, "conversations", {
        id: "local-main",
        messages: Array.isArray(legacy.messages) ? legacy.messages : [],
        ...(legacy.title || deriveTitle(legacy.messages)
          ? { title: legacy.title || deriveTitle(legacy.messages) }
          : {}),
        createdAt: legacy.createdAt ?? now,
        updatedAt: legacy.updatedAt ?? now,
        ...(legacy.archived ? { archived: true } : {}),
      });
    }
    await this.db.remove(owner, "conversations", "default");
  }

  async get(owner: string, rawId: unknown): Promise<StoredConversation> {
    const id = parseThreadId(rawId ?? "local-main");
    await this.migrateLegacy(owner);
    const existing = await this.db.get<StoredConversation>(owner, "conversations", id);
    if (existing) return publicRecord(existing);
    const now = new Date().toISOString();
    return { id, messages: [], createdAt: now, updatedAt: now };
  }

  async save(owner: string, rawId: unknown, messages: unknown[]) {
    const id = parseThreadId(rawId ?? "local-main");
    await this.migrateLegacy(owner);
    const existing = await this.db.get<StoredConversation>(owner, "conversations", id);
    const now = new Date().toISOString();
    const title = existing?.title?.trim() || deriveTitle(messages);
    const record: StoredConversation = {
      id,
      messages,
      ...(title ? { title } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.archived ? { archived: true } : {}),
    };
    await this.db.put(owner, "conversations", record);
    return publicRecord(record);
  }

  async list(owner: string): Promise<ConversationSummary[]> {
    await this.migrateLegacy(owner);
    const records = await this.db.list<StoredConversation>(owner, "conversations");
    return records
      .filter((record) => record && typeof record.id === "string" && record.id !== "default")
      .map((record) => ({
        id: record.id,
        ...(record.title ? { title: record.title } : {}),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        archived: Boolean(record.archived),
      }))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async patch(
    owner: string,
    rawId: unknown,
    input: { title?: string; archived?: boolean },
  ): Promise<StoredConversation> {
    const current = await this.get(owner, rawId);
    const title =
      input.title !== undefined
        ? input.title.trim().replace(/\s+/g, " ").slice(0, 160) || undefined
        : current.title;
    const archived =
      input.archived !== undefined ? Boolean(input.archived) : Boolean(current.archived);
    const record: StoredConversation = {
      id: current.id,
      messages: current.messages,
      ...(title ? { title } : {}),
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
      ...(archived ? { archived: true } : {}),
    };
    await this.db.put(owner, "conversations", record);
    return publicRecord(record);
  }

  async remove(owner: string, rawId: unknown) {
    const id = parseThreadId(rawId);
    await this.migrateLegacy(owner);
    await this.db.remove(owner, "conversations", id);
    return { ok: true, id };
  }

  async messages(owner: string): Promise<unknown[]> {
    await this.migrateLegacy(owner);
    const records = await this.db.list<StoredConversation>(owner, "conversations");
    return records.flatMap((record) =>
      Array.isArray(record.messages) ? record.messages : [],
    );
  }
}
