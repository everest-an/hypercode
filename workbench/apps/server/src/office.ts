import { inflateRawSync } from "node:zlib";

const MAX_UNCOMPRESSED_ENTRY = 20 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 200_000;

function decodeXml(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripXmlTags(value: string) {
  return decodeXml(value.replace(/<[^>]+>/g, ""));
}

function readZipEntries(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes);
  const min = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= min; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) return undefined;
  const count = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (count > 5000 || directoryOffset >= buffer.length) return undefined;
  const entries = new Map<string, Buffer>();
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) break;
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) break;
    const name = buffer.subarray(nameStart, nameEnd).toString("utf8");
    cursor = nameEnd + extraLength + commentLength;
    if (name.endsWith("/") || (flags & 1) !== 0) continue;
    if (uncompressedSize > MAX_UNCOMPRESSED_ENTRY) continue;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50)
      continue;
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) continue;
    const compressed = buffer.subarray(dataStart, dataEnd);
    try {
      if (method === 0) entries.set(name, Buffer.from(compressed));
      else if (method === 8)
        entries.set(
          name,
          inflateRawSync(compressed, { maxOutputLength: MAX_UNCOMPRESSED_ENTRY }),
        );
    } catch {
      // Skip entries that cannot be inflated; preview stays best-effort.
    }
  }
  return entries;
}

function docxText(entries: Map<string, Buffer>) {
  const document = entries.get("word/document.xml");
  if (!document) return "";
  const xml = document.toString("utf8");
  const withBreaks = xml
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<\/w:tc>/g, "\t");
  return stripXmlTags(withBreaks)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_PREVIEW_CHARS);
}

function pptxText(entries: Map<string, Buffer>) {
  const slides = [...entries.keys()]
    .map((name) => ({ name, match: name.match(/^ppt\/slides\/slide(\d+)\.xml$/i) }))
    .filter(
      (entry): entry is { name: string; match: RegExpMatchArray } => Boolean(entry.match),
    )
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  const parts: string[] = [];
  for (const slide of slides) {
    const xml = entries.get(slide.name)?.toString("utf8") ?? "";
    const blocks = [...xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi)]
      .map((match) =>
        [...match[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi)]
          .map((run) => decodeXml(run[1]))
          .join("")
          .trim(),
      )
      .filter(Boolean);
    if (!blocks.length) continue;
    parts.push(`Slide ${Number(slide.match[1])}\n${blocks.join("\n")}`);
  }
  return parts.join("\n\n").slice(0, MAX_PREVIEW_CHARS);
}

function xlsxText(entries: Map<string, Buffer>) {
  const sharedXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const shared = [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)].map((match) =>
    [...match[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)]
      .map((part) => decodeXml(part[1]))
      .join(""),
  );
  const workbook = entries.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const sheetNames = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/gi)].map((match) =>
    decodeXml(match[1]),
  );
  const sheets = [...entries.keys()]
    .map((name) => ({ name, match: name.match(/^xl\/worksheets\/sheet(\d+)\.xml$/i) }))
    .filter(
      (entry): entry is { name: string; match: RegExpMatchArray } => Boolean(entry.match),
    )
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  const parts: string[] = [];
  for (const [index, sheet] of sheets.entries()) {
    const xml = entries.get(sheet.name)?.toString("utf8") ?? "";
    const rows: string[] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      if (rows.length >= 300) break;
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cellMatch[1];
        const body = cellMatch[2];
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
        const value = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body)?.[1] ?? "";
        if (type === "s") cells.push(shared[Number(value)] ?? "");
        else if (type === "inlineStr")
          cells.push(
            [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)]
              .map((part) => decodeXml(part[1]))
              .join(""),
          );
        else cells.push(decodeXml(value));
      }
      const line = cells.join("\t").trimEnd();
      if (line.trim()) rows.push(line);
    }
    if (rows.length)
      parts.push(`${sheetNames[index] ? `${sheetNames[index]}\n` : ""}${rows.join("\n")}`);
  }
  if (!parts.length && shared.length) parts.push(shared.join("\n"));
  return parts.join("\n\n").slice(0, MAX_PREVIEW_CHARS);
}

export function officePreviewKind(name: string, mimeType?: string) {
  const lower = name.toLowerCase();
  if (
    lower.endsWith(".docx") ||
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  )
    return "docx" as const;
  if (
    lower.endsWith(".pptx") ||
    mimeType === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  )
    return "pptx" as const;
  if (
    lower.endsWith(".xlsx") ||
    mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  )
    return "xlsx" as const;
  return undefined;
}

export function extractOfficeText(name: string, mimeType: string | undefined, bytes: Uint8Array) {
  const kind = officePreviewKind(name, mimeType);
  if (!kind) return undefined;
  if (bytes.length > 60 * 1024 * 1024) return { kind, text: "" };
  const entries = readZipEntries(bytes);
  if (!entries) return { kind, text: "" };
  const text = kind === "docx" ? docxText(entries) : kind === "pptx" ? pptxText(entries) : xlsxText(entries);
  return { kind, text };
}
