import { randomBytes, randomUUID } from "node:crypto";
import type { Artifact } from "../../../packages/domain/src/index.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Files } from "./files.ts";

export interface FileShare {
  id: string;
  token: string;
  fileId: string;
  fileName: string;
  createdAt: string;
  expiresAt: string;
  downloads: number;
}

const MAX_SHARE_DAYS = 30;

export class Shares {
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly files: Files,
    private readonly now: () => number = Date.now,
  ) {}

  private decorate(share: FileShare) {
    return {
      id: share.id,
      fileId: share.fileId,
      fileName: share.fileName,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      downloads: share.downloads,
      expired: Date.parse(share.expiresAt) <= this.now(),
      url: `${this.config.publicUrl.replace(/\/+$/, "")}/api/share/${share.token}`,
    };
  }

  async create(owner: string, fileId: string, input: { expiresInDays?: number } = {}) {
    const file = await this.files.get(owner, fileId);
    const days = Number.isFinite(Number(input.expiresInDays))
      ? Math.max(1, Math.min(MAX_SHARE_DAYS, Math.trunc(Number(input.expiresInDays))))
      : 7;
    const share: FileShare = {
      id: randomUUID(),
      token: randomBytes(24).toString("hex"),
      fileId: file.id,
      fileName: file.name,
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + days * 24 * 60 * 60 * 1000).toISOString(),
      downloads: 0,
    };
    await this.db.put(owner, "shares", share);
    return this.decorate(share);
  }

  async list(owner: string, fileId?: string) {
    const shares = await this.db.list<FileShare>(owner, "shares");
    return shares
      .filter((share) => !fileId || share.fileId === fileId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((share) => this.decorate(share));
  }

  async remove(owner: string, id: string) {
    const share = await this.db.get<FileShare>(owner, "shares", id);
    if (!share) throw new AppError("Share link not found", 404);
    await this.db.remove(owner, "shares", id);
    return { ok: true };
  }

  async resolve(token: string): Promise<
    | { expired: true }
    | { expired: false; file: Artifact; bytes: Uint8Array; share: FileShare }
    | undefined
  > {
    if (!/^[a-f0-9]{32,64}$/i.test(token)) return undefined;
    const records = await this.db.scan<FileShare>("shares");
    const found = records.find((record) => record.value.token === token);
    if (!found) return undefined;
    const share = found.value;
    if (Date.parse(share.expiresAt) <= this.now()) return { expired: true };
    const file = await this.files.get(found.owner, share.fileId);
    const bytes = await this.files.bytes(found.owner, share.fileId);
    const updated = { ...share, downloads: share.downloads + 1 };
    await this.db.put(found.owner, "shares", updated).catch(() => undefined);
    return { expired: false, file, bytes, share: updated };
  }
}
