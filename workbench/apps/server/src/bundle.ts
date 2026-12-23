import { Readable } from "node:stream";
import { createGzip, createGunzip } from "node:zlib";

const BLOCK = 512;
const MANIFEST_NAME = "export.json";
const MANIFEST_LIMIT = 100 * 1024 * 1024;
const FILE_LIMIT = 10 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function writeAscii(target: Uint8Array, offset: number, value: string, length: number) {
  const bytes = encoder.encode(value);
  if (bytes.length > length) throw new Error("Tar field is too long");
  target.set(bytes, offset);
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number) {
  const text = Math.max(0, Math.trunc(value)).toString(8);
  if (text.length > length - 1) throw new Error("Tar value is too large");
  writeAscii(target, offset, `${text.padStart(length - 1, "0")}\0`, length);
}

function header(name: string, size: number, mtime: number) {
  const bytes = new Uint8Array(BLOCK);
  writeAscii(bytes, 0, name, 100);
  writeAscii(bytes, 100, "0000644\0", 8);
  writeAscii(bytes, 108, "0000000\0", 8);
  writeAscii(bytes, 116, "0000000\0", 8);
  writeOctal(bytes, 124, 12, size);
  writeOctal(bytes, 136, 12, mtime);
  bytes.fill(0x20, 148, 156);
  bytes[156] = "0".charCodeAt(0);
  writeAscii(bytes, 257, "ustar\0", 6);
  writeAscii(bytes, 263, "00", 2);
  let checksum = 0;
  for (const byte of bytes) checksum += byte;
  const text = checksum.toString(8).padStart(6, "0");
  writeAscii(bytes, 148, `${text}\0 `, 8);
  return bytes;
}

function padding(size: number) {
  const remainder = size % BLOCK;
  return remainder === 0 ? 0 : BLOCK - remainder;
}

function readString(bytes: Uint8Array, offset: number, length: number) {
  const slice = bytes.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return decoder.decode(end === -1 ? slice : slice.subarray(0, end));
}

function readSize(bytes: Uint8Array) {
  const text = readString(bytes, 124, 12).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error("Invalid tar entry size");
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0 || value > MANIFEST_LIMIT) {
    throw new Error("Tar entry is too large");
  }
  return value;
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) return right;
  const result = new Uint8Array(left.length + right.length);
  result.set(left);
  result.set(right, left.length);
  return result;
}

export type TarEntry = { name: string; bytes: Uint8Array };

/** Yields validated entries from a gzip-compressed tar made by createBundleStream. */
export async function* parseBundle(
  stream: AsyncIterable<Uint8Array>,
): AsyncGenerator<TarEntry> {
  let buffer: Uint8Array = new Uint8Array(0);
  let current: { name: string; size: number; remaining: number; chunks: Uint8Array[] } | null = null;
  let pad = 0;
  let ended = false;

  const finish = (entry: NonNullable<typeof current>): TarEntry => {
    const bytes = new Uint8Array(entry.size);
    let offset = 0;
    for (const chunk of entry.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { name: entry.name, bytes };
  };

  for await (const incoming of stream) {
    if (ended) continue;
    buffer = concat(buffer, incoming);
    while (buffer.length > 0) {
      if (pad > 0) {
        const take = Math.min(pad, buffer.length);
        buffer = buffer.subarray(take);
        pad -= take;
        if (pad > 0) break;
      }
      if (!current) {
        if (buffer.length < BLOCK) break;
        const header = buffer.subarray(0, BLOCK);
        buffer = buffer.subarray(BLOCK);
        if (header.every((byte) => byte === 0)) {
          ended = true;
          buffer = new Uint8Array(0);
          break;
        }
        const name = readString(header, 0, 100);
        const type = String.fromCharCode(header[156]);
        if (type !== "0" && type !== "\0") throw new Error("Unsupported tar entry type");
        if (name !== MANIFEST_NAME && !/^files\/[0-9a-fA-F-]{36}$/.test(name)) {
          throw new Error(`Unsupported bundle path: ${name}`);
        }
        const size = readSize(header);
        if (name === MANIFEST_NAME && size > MANIFEST_LIMIT) {
          throw new Error("Bundle manifest is too large");
        }
        if (name !== MANIFEST_NAME && size > FILE_LIMIT) {
          throw new Error("Each bundled file must be 10 MB or smaller");
        }
        current = { name, size, remaining: size, chunks: [] };
        if (size === 0) {
          yield finish(current);
          pad = 0;
          current = null;
          continue;
        }
      }
      if (current) {
        const take = Math.min(buffer.length, current.remaining);
        if (take > 0) {
          current.chunks.push(buffer.subarray(0, take));
          buffer = buffer.subarray(take);
          current.remaining -= take;
        }
        if (current.remaining === 0) {
          const done = current;
          current = null;
          pad = padding(done.size);
          yield finish(done);
        }
        if (take === 0) break;
      }
    }
  }
  if (current) throw new Error("Truncated bundle");
}

/** Streams a HyperCode export manifest and file bytes as a gzip-compressed tar. */
export function createBundleStream(input: {
  manifest: unknown;
  files: Array<{ id: string; read: () => Promise<Uint8Array> }>;
}) {
  async function* generate() {
    const manifest = encoder.encode(JSON.stringify(input.manifest, null, 2));
    const mtime = Math.floor(Date.now() / 1000);
    yield header(MANIFEST_NAME, manifest.length, mtime);
    yield manifest;
    const manifestPad = padding(manifest.length);
    if (manifestPad) yield new Uint8Array(manifestPad);
    for (const file of input.files) {
      const bytes = await file.read();
      yield header(`files/${file.id}`, bytes.length, mtime);
      yield bytes;
      const filePad = padding(bytes.length);
      if (filePad) yield new Uint8Array(filePad);
    }
    yield new Uint8Array(BLOCK * 2);
  }
  const stream = Readable.from(generate()).pipe(createGzip());
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
}

export function gunzipBody(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  return Readable.fromWeb(body as never).pipe(createGunzip());
}
