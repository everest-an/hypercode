import type { RunAgentInput } from "@ag-ui/core";
import { extractText } from "unpdf";

type Messages = RunAgentInput["messages"];
type Message = Messages[number];

export interface AttachmentFiles {
  get(owner: string, id: string): Promise<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    pageCount?: number;
  }>;
  bytes(owner: string, id: string): Promise<Uint8Array>;
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 40_000;
const MAX_IMAGES = 4;
const MAX_ATTACHMENTS = 6;

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) return String(part.text ?? "");
      return "";
    })
    .join("\n");
}

/** Artifact ids that the mobile composer appends after `Attached files:`. */
export function attachmentIdsFromMessage(message: Message): string[] {
  const text = messageText(message);
  const ids = [...text.matchAll(/artifact ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)]
    .map((match) => match[1].toLowerCase());
  return [...new Set(ids)].slice(0, MAX_ATTACHMENTS);
}

export async function extractPdfText(bytes: Uint8Array): Promise<{ pages: number; text: string }> {
  try {
    const result = await extractText(new Uint8Array(bytes), { mergePages: true });
    return {
      pages: result.totalPages,
      text: String(result.text ?? ""),
    };
  } catch (error) {
    throw new Error(
      `PDF text extraction failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Turn files referenced by the latest user message into real model inputs:
 * images become multimodal image parts, PDFs/text files become extracted text.
 * Everything is loaded through the owner-scoped Files service, so a crafted
 * artifact id from another workspace cannot be read.
 */
export async function enrichAttachmentMessages(
  files: AttachmentFiles,
  owner: string,
  messages: Messages,
  options: { vision?: boolean } = {},
): Promise<Messages> {
  const index = messages.findLastIndex((message) => message.role === "user");
  if (index < 0) return messages;
  const message = messages[index];
  const ids = attachmentIdsFromMessage(message);
  if (!ids.length) return messages;

  const existingParts: unknown[] = Array.isArray(message.content)
    ? [...message.content]
    : [{ type: "text", text: messageText(message) || "Please look at the attached file." }];
  const notes: string[] = [];
  const imageParts: unknown[] = [];
  let imageCount = 0;

  for (const id of ids) {
    let file: Awaited<ReturnType<AttachmentFiles["get"]>>;
    let bytes: Uint8Array;
    try {
      file = await files.get(owner, id);
      if (file.size > MAX_ATTACHMENT_BYTES || file.size <= 0) {
        notes.push(`[Attachment ${file.name}: skipped, size ${file.size} bytes exceeds the 10 MiB limit]`);
        continue;
      }
      bytes = await files.bytes(owner, id);
    } catch {
      notes.push(`[Attachment ${id}: not found in this workspace]`);
      continue;
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      notes.push(`[Attachment ${file.name}: skipped, exceeds the 10 MiB limit]`);
      continue;
    }
    const mime = (file.mimeType || "application/octet-stream").toLowerCase();
    const name = file.name || id;
    if (mime.startsWith("image/")) {
      if (!options.vision) {
        notes.push(
          `[Image attached: ${name} (${mime}, ${bytes.length} bytes). The current model is not vision-capable; switch to a vision model to let HyperCode look at this image.]`,
        );
      } else if (imageCount < MAX_IMAGES) {
        imageParts.push({
          type: "image",
          source: { type: "data", value: Buffer.from(bytes).toString("base64"), mimeType: mime },
        });
        imageCount += 1;
        notes.push(`[Image attached: ${name} (${mime}, ${bytes.length} bytes)]`);
      } else {
        notes.push(`[Image ${name}: skipped, at most ${MAX_IMAGES} images per message]`);
      }
      continue;
    }
    if (mime === "application/pdf" || name.toLowerCase().endsWith(".pdf")) {
      try {
        const extracted = await extractPdfText(bytes);
        const text = extracted.text.trim();
        notes.push(
          `[PDF attached: ${name} (${extracted.pages} pages${file.pageCount ? `, ${file.pageCount} in index` : ""})]\n` +
            (text
              ? text.slice(0, MAX_TEXT_CHARS) + (text.length > MAX_TEXT_CHARS ? "\n[PDF text truncated]" : "")
              : "[No extractable text in this PDF; it may be a scanned document. OCR is not enabled yet.]"),
        );
      } catch (error) {
        notes.push(`[PDF attached: ${name}; could not extract text: ${error instanceof Error ? error.message : "unknown error"}]`);
      }
      continue;
    }
    if (
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime === "text/markdown" ||
      mime === "text/csv" ||
      /\.(txt|md|csv|json|log|ya?ml)$/i.test(name)
    ) {
      const text = Buffer.from(bytes).toString("utf8");
      notes.push(
        `[Text file attached: ${name}]\n${text.slice(0, MAX_TEXT_CHARS)}${text.length > MAX_TEXT_CHARS ? "\n[Text truncated]" : ""}`,
      );
      continue;
    }
    notes.push(
      `[Attachment: ${name} (${mime}, ${bytes.length} bytes). Stored in Files; this file type cannot be inspected by the current model input yet.]`,
    );
  }

  if (imageParts.length === 0 && notes.length === 0) return messages;
  const content = [
    ...existingParts,
    ...imageParts,
    ...(notes.length ? [{ type: "text", text: notes.join("\n\n") }] : []),
  ];
  const next = [...messages];
  next[index] = { ...message, content } as Message;
  return next;
}
