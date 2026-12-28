import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  clearAttachmentCache,
  enrichAttachmentMessages,
} from "../apps/server/src/engine/attachments.ts";
import {
  clearImageSearchCache,
  searchImages,
} from "../apps/server/src/engine/images.ts";

test("image search caches repeated queries with fresh ids and clears explicitly", async () => {
  clearImageSearchCache();
  let calls = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    const url = String(input);
    if (init?.method === "HEAD") return new Response(null, { status: 404 });
    if (url.startsWith("https://api.openverse.org/")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              url: "https://img.test/red-panda.jpg",
              title: "Red panda",
              creator: "Photographer",
              license: "CC-BY",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.startsWith("https://commons.wikimedia.org/")) {
      return new Response(JSON.stringify({ query: { pages: {} } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const first = await searchImages({ query: "red panda", limit: 2, fetchImpl });
  assert.equal(first.images.length, 1);
  assert.match(first.images[0]?.url ?? "", /red-panda/);
  const callsAfterFirst = calls;
  const second = await searchImages({ query: "  Red Panda  ", limit: 2, fetchImpl });
  assert.equal(calls, callsAfterFirst, "cache hit avoids network requests");
  assert.equal(second.images[0]?.url, first.images[0]?.url);
  assert.notEqual(second.id, first.id, "each response gets a fresh id");
  clearImageSearchCache();
  await searchImages({ query: "red panda", limit: 2, fetchImpl });
  assert.ok(calls > callsAfterFirst, "clearing forces a fresh lookup");
});

test("PDF text extraction is cached per owner and file without rereading bytes", async () => {
  clearAttachmentCache();
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("Cached invoice 99", { x: 50, y: 700, size: 18, font });
  const bytes = await doc.save();
  let byteReads = 0;
  const id = "66666666-6666-4666-8666-666666666666";
  const message = {
    id: "m-pdf",
    role: "user" as const,
    content: `Summarize this\n\nAttached files:\n- report.pdf (application/pdf, artifact ID: ${id})`,
  };
  const files = {
    async get() {
      return { id, name: "report.pdf", mimeType: "application/pdf", size: bytes.length };
    },
    async bytes() {
      byteReads += 1;
      return bytes;
    },
  };
  const first = await enrichAttachmentMessages(files, "owner-cache", [message]);
  assert.match(JSON.stringify(first[0].content), /Cached invoice 99/);
  assert.equal(byteReads, 1);
  const second = await enrichAttachmentMessages(files, "owner-cache", [message]);
  assert.match(JSON.stringify(second[0].content), /Cached invoice 99/);
  assert.equal(byteReads, 1, "cached PDF skips reading file bytes");
  await enrichAttachmentMessages(files, "other-owner", [message]);
  assert.equal(byteReads, 2, "cache is isolated by owner");
});
