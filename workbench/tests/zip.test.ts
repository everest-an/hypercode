import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { createZip } from "../apps/server/src/zip.ts";

test("createZip writes deflated UTF-8 entries readable from local headers", () => {
  const entries = [
    { path: "index.html", bytes: Buffer.from("<h1>Hello</h1>") },
    { path: "assets/app.js", bytes: Buffer.from("console.log('zip')") },
  ];
  const zip = createZip(entries, { modifiedAt: new Date(2026, 0, 2, 3, 4, 6) });
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  let offset = 0;
  const decoded = new Map<string, string>();
  for (let index = 0; index < entries.length; index += 1) {
    assert.equal(zip.readUInt32LE(offset), 0x04034b50);
    const flags = zip.readUInt16LE(offset + 6);
    assert.equal(flags & 0x0800, 0x0800);
    const method = zip.readUInt16LE(offset + 8);
    assert.equal(method, 8);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const uncompressedSize = zip.readUInt32LE(offset + 22);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const dataStart = offset + 30 + nameLength + extraLength;
    const compressed = zip.subarray(dataStart, dataStart + compressedSize);
    const inflated = inflateRawSync(compressed);
    assert.equal(inflated.length, uncompressedSize);
    decoded.set(name, inflated.toString("utf8"));
    offset = dataStart + compressedSize;
  }
  assert.deepEqual(Object.fromEntries(decoded), {
    "index.html": "<h1>Hello</h1>",
    "assets/app.js": "console.log('zip')",
  });
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 12), entries.length);
});
