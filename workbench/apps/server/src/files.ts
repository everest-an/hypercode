import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Artifact } from "../../../packages/domain/src/index.ts";
import { fillPdf, inspectPdf } from "../../../packages/integrations/src/pdf.ts";
import type { Auth } from "./auth.ts";
import { storageLimitFor, type Config } from "./config.ts";
import type { Store } from "./db.ts";
import { AppError } from "./errors.ts";

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  "image/avif": ".avif",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};
const KNOWN_TYPES: Record<string, string> = {
  ...IMAGE_TYPES,
  "application/json": ".json",
  "application/msword": ".doc",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/vnd.rar": ".rar",
  "application/x-7z-compressed": ".7z",
  "application/x-tar": ".tar",
  "application/gzip": ".gz",
  "application/epub+zip": ".epub",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "text/csv": ".csv",
  "text/markdown": ".md",
  "text/plain": ".txt",
};
/** Never serve active content inline from the app origin. */
const ACTIVE_CONTENT = new Set(["image/svg+xml", "text/html", "application/xhtml+xml"]);

/** HTML artifacts keep octet-stream downloads but get a sandboxed preview URL. */
export function isHtmlArtifact(file: Pick<Artifact, "name" | "mimeType">) {
  return (
    file.mimeType === "text/html" ||
    file.mimeType === "application/xhtml+xml" ||
    /\.html?$/i.test(file.name)
  );
}

/** Best-effort MIME type for files that arrive without one (mail, computer exports). */
export function mimeForName(name: string): string {
  const extension = extname(name).toLowerCase();
  if (extension === ".pdf") return "application/pdf";
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  if (extension === ".gif") return "image/gif";
  if (extension === ".heic") return "image/heic";
  if (extension === ".heif") return "image/heif";
  if (extension === ".avif") return "image/avif";
  if (extension === ".bmp") return "image/bmp";
  if (extension === ".tif" || extension === ".tiff") return "image/tiff";
  if (extension === ".txt" || extension === ".log") return "text/plain";
  if (extension === ".md" || extension === ".mdx") return "text/markdown";
  if (extension === ".csv") return "text/csv";
  if (extension === ".json") return "application/json";
  if (extension === ".html" || extension === ".htm") return "text/html";
  if (extension === ".css") return "text/css";
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") return "text/javascript";
  if (extension === ".svg") return "image/svg+xml";
  if (extension === ".ico") return "image/x-icon";
  if (extension === ".webmanifest") return "application/manifest+json";
  if (extension === ".woff2") return "font/woff2";
  if (extension === ".map") return "application/json";
  if (extension === ".xml") return "application/xml";
  if (extension === ".yaml" || extension === ".yml") return "text/yaml";
  if (extension === ".mp4" || extension === ".m4v") return "video/mp4";
  if (extension === ".webm") return "video/webm";
  if (extension === ".mov") return "video/quicktime";
  if (extension === ".mkv") return "video/x-matroska";
  if (extension === ".avi") return "video/x-msvideo";
  if (extension === ".mpg" || extension === ".mpeg") return "video/mpeg";
  if (extension === ".3gp") return "video/3gpp";
  if (extension === ".mp3") return "audio/mpeg";
  if (extension === ".wav") return "audio/wav";
  if (extension === ".m4a") return "audio/mp4";
  if (extension === ".aac") return "audio/aac";
  if (extension === ".ogg" || extension === ".oga") return "audio/ogg";
  if (extension === ".opus") return "audio/ogg";
  if (extension === ".flac") return "audio/flac";
  if (extension === ".wma") return "audio/x-ms-wma";
  if (extension === ".pptx") return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (extension === ".docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (extension === ".xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (extension === ".ppt") return "application/vnd.ms-powerpoint";
  if (extension === ".doc") return "application/msword";
  if (extension === ".xls") return "application/vnd.ms-excel";
  if (extension === ".zip") return "application/zip";
  if (extension === ".rar") return "application/vnd.rar";
  if (extension === ".7z") return "application/x-7z-compressed";
  if (extension === ".tar") return "application/x-tar";
  if (extension === ".gz") return "application/gzip";
  if (extension === ".epub") return "application/epub+zip";
  return "application/octet-stream";
}

function safeFileName(name: string, fallback: string) {
  const base = name.split(/[\\/]/).at(-1) || fallback;
  return Array.from(base)
    .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .join("")
    .slice(0, 180) || fallback;
}

function extensionFor(name: string, mimeType: string) {
  const known = KNOWN_TYPES[mimeType];
  if (known) return known;
  const extension = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(extension) ? extension : ".bin";
}

function isPdf(name: string, mimeType: string, bytes: Uint8Array) {
  return (
    mimeType === "application/pdf" ||
    name.toLowerCase().endsWith(".pdf") ||
    Buffer.from(bytes.subarray(0, 5)).toString() === "%PDF-"
  );
}

export class Files {
  constructor(
    private readonly db: Store,
    private readonly config: Config,
    private readonly auth: Auth,
  ) {}
  private async save(owner: string, artifact: Artifact, bytes: Uint8Array) {
    const directory = join(this.config.dataDir, "files");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const extension = extensionFor(artifact.name, artifact.mimeType);
    await writeFile(join(directory, `${artifact.id}${extension}`), bytes, {
      mode: 0o600,
      flag: "wx",
    });
    await this.db.put(owner, "files", artifact);
    return this.signed(owner, artifact);
  }
  private async importArtifact(
    owner: string,
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    source: string,
    parentId: string | undefined,
    pdfOnly: boolean,
  ): Promise<Artifact> {
    if (bytes.length > MAX_FILE_BYTES)
      throw new AppError("Files must be 100 MB or smaller", 413);
    await this.assertStorage(owner, bytes.length);
    const safeName = safeFileName(name, pdfOnly ? "document.pdf" : "file");
    const pdf = pdfOnly || isPdf(safeName, mimeType, bytes);
    if (pdfOnly && !pdf) throw new AppError("Choose a PDF file", 422);
    const metadata = pdf ? await inspectPdf(bytes) : undefined;
    if (metadata && metadata.pageCount > 500)
      throw new AppError("PDFs must have 500 pages or fewer", 422);
    const providedMime = mimeType?.trim().toLowerCase() ?? "";
    const genericMime =
      !providedMime ||
      providedMime === "application/octet-stream" ||
      providedMime === "binary/octet-stream";
    const rawMime = pdf
      ? "application/pdf"
      : genericMime
        ? mimeForName(safeName)
        : providedMime;
    const resolvedMime = ACTIVE_CONTENT.has(rawMime) ? "application/octet-stream" : rawMime;
    const kind: Artifact["kind"] = pdf
      ? "pdf"
      : resolvedMime.startsWith("image/")
        ? "image"
        : "file";
    const artifact: Artifact = {
      id: randomUUID(),
      name: safeName,
      mimeType: resolvedMime,
      size: bytes.length,
      pageCount: metadata?.pageCount ?? 0,
      ...(metadata?.fields ? { fields: metadata.fields } : {}),
      kind,
      url: "",
      createdAt: new Date().toISOString(),
      source,
      parentId,
    };
    return this.save(owner, artifact, bytes);
  }
  /** Import a PDF from a trusted app path (mail, browser download, computer). */
  import(owner: string, name: string, bytes: Uint8Array, source: string, parentId?: string) {
    return this.importArtifact(owner, name, "application/pdf", bytes, source, parentId, true);
  }
  /** Import an uploaded file. PDFs are validated; images and other files are stored as-is. */
  importUpload(
    owner: string,
    name: string,
    mimeType: string,
    bytes: Uint8Array,
    source: string,
    parentId?: string,
  ) {
    return this.importArtifact(
      owner,
      name,
      mimeType || mimeForName(name),
      bytes,
      source,
      parentId,
      false,
    );
  }
  signed(owner: string, file: Artifact): Artifact {
    return {
      ...file,
      url: this.auth.sign(owner, `/api/files/${file.id}/content`, 24 * 60 * 60 * 1000),
      ...(isHtmlArtifact(file)
        ? {
            previewUrl: this.auth.sign(
              owner,
              `/api/files/${file.id}/preview`,
              24 * 60 * 60 * 1000,
            ),
          }
        : {}),
    };
  }
  async list(owner: string) {
    return (await this.db.list<Artifact>(owner, "files")).map((file) => this.signed(owner, file));
  }
  async records(owner: string) {
    return this.db.list<Artifact>(owner, "files");
  }
  async storage(owner: string) {
    let quota = await this.db.getQuota(owner);
    // Dedicated single-tenant deployments can record the plan on the quota
    // owner while the access key writes files under its own hashed owner.
    if (quota.plan !== "paid") {
      const fallback = (process.env.LLM_DEFAULT_OWNER || "tenant").trim();
      if (fallback && fallback !== owner) {
        const tenantQuota = await this.db.getQuota(fallback);
        if (tenantQuota.plan === "paid") quota = tenantQuota;
      }
    }
    const usedBytes = await this.db.storageBytes(owner);
    const limitBytes = storageLimitFor(quota.plan, this.config);
    return { usedBytes, limitBytes, exceeded: usedBytes >= limitBytes };
  }
  async assertStorage(owner: string, additionalBytes: number) {
    if (!Number.isFinite(additionalBytes) || additionalBytes < 0)
      throw new AppError("Invalid file size", 422);
    const status = await this.storage(owner);
    if (status.usedBytes + additionalBytes > status.limitBytes) {
      const limit = Math.ceil(status.limitBytes / (1024 * 1024));
      throw new AppError(
        `Storage limit reached (${limit} MB on your plan). Delete files or upgrade your plan.`,
        413,
      );
    }
  }
  /** Remove every stored file belonging to an owner before the account row is deleted. */
  async removeOwner(owner: string) {
    const artifacts = await this.db.list<Artifact>(owner, "files");
    for (const file of artifacts) {
      await rm(this.pathFor(file), { force: true }).catch(() => {});
      await this.db.remove(owner, "files", file.id).catch(() => {});
    }
  }
  async get(owner: string, id: string) {
    const file = await this.db.get<Artifact>(owner, "files", id);
    if (!file) throw new AppError("File not found", 404);
    return file;
  }
  private pathFor(file: Artifact) {
    return join(this.config.dataDir, "files", `${file.id}${extensionFor(file.name, file.mimeType)}`);
  }
  async bytes(owner: string, id: string) {
    const file = await this.get(owner, id);
    return readFile(this.pathFor(file));
  }
  async stream(owner: string, id: string, range?: { start: number; end: number }) {
    const file = await this.get(owner, id);
    return {
      file,
      stream: createReadStream(this.pathFor(file), range),
    };
  }
  async fill(owner: string, id: string, values: Record<string, string | boolean>) {
    const file = await this.get(owner, id);
    if (file.mimeType !== "application/pdf")
      throw new AppError("Only PDF documents can be filled", 422);
    const bytes = await this.bytes(owner, id);
    const output = await fillPdf(bytes, values);
    return this.import(
      owner,
      `${file.name.replace(/\.pdf$/i, "")} — filled.pdf`,
      output,
      `Filled from ${file.name}`,
      id,
    );
  }
}
