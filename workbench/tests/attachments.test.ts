import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  attachmentIdsFromMessage,
  enrichAttachmentMessages,
  extractPdfText,
} from "../apps/server/src/engine/attachments.ts";
import { modelSupportsVision } from "../apps/server/src/engine/tanstack-agent.ts";

test("detects multimodal model capabilities conservatively", () => {
  assert.equal(modelSupportsVision("openai/deepseek-flash"), true);
  assert.equal(modelSupportsVision("trust3/claude-opus-5-5"), true);
  assert.equal(modelSupportsVision("trust3/deepseek-flash"), false);
  assert.equal(modelSupportsVision("trust3/unknown-new-model"), false);
});

test("extracts text from a PDF", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("HyperCode multimodal PDF", { x: 50, y: 700, size: 20, font });
  const bytes = await doc.save();
  const result = await extractPdfText(bytes);
  assert.equal(result.pages, 1);
  assert.match(result.text, /HyperCode multimodal PDF/);
});

test("enriches the latest user message with images, PDF text and text files", async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Invoice number 42", { x: 50, y: 700, size: 18, font });
  const pdfBytes = await pdf.save();
  const pngBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
  const txtBytes = new TextEncoder().encode("notes from the customer");
  const files = {
    "11111111-1111-4111-8111-111111111111": {
      id: "11111111-1111-4111-8111-111111111111",
      name: "shot.png",
      mimeType: "image/png",
      size: pngBytes.length,
      bytes: pngBytes,
    },
    "22222222-2222-4222-8222-222222222222": {
      id: "22222222-2222-4222-8222-222222222222",
      name: "invoice.pdf",
      mimeType: "application/pdf",
      size: pdfBytes.length,
      bytes: pdfBytes,
    },
    "33333333-3333-4333-8333-333333333333": {
      id: "33333333-3333-4333-8333-333333333333",
      name: "brief.txt",
      mimeType: "text/plain",
      size: txtBytes.length,
      bytes: txtBytes,
    },
  };
  const userText = [
    "请结合附件回答",
    "",
    "Attached files:",
    "- shot.png (image/png, artifact ID: 11111111-1111-4111-8111-111111111111)",
    "- invoice.pdf (application/pdf, artifact ID: 22222222-2222-4222-8222-222222222222)",
    "- brief.txt (text/plain, artifact ID: 33333333-3333-4333-8333-333333333333)",
  ].join("\n");
  const message = { id: "m1", role: "user" as const, content: userText };
  assert.equal(attachmentIdsFromMessage(message).length, 3);
  const messages = await enrichAttachmentMessages(
    {
      get: async (_owner, id) => {
        const file = files[id as keyof typeof files];
        if (!file) throw new Error("not found");
        return file;
      },
      bytes: async (_owner, id) => files[id as keyof typeof files].bytes,
    },
    "owner-a",
    [message],
    { vision: true },
  );
  const content = messages[0].content as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(content));
  const image = content.find((part) => part.type === "image");
  assert.equal(image?.source && (image.source as { mimeType?: string }).mimeType, "image/png");
  const text = content
    .filter((part) => part.type === "text")
    .map((part) => String(part.text ?? ""))
    .join("\n");
  assert.match(text, /Invoice number 42/);
  assert.match(text, /notes from the customer/);
});

test("keeps images text-only when the current model has no vision", async () => {
  const pngBytes = new Uint8Array([137, 80, 78, 71]);
  const message = {
    id: "m3",
    role: "user" as const,
    content: "看图\n\nAttached files:\n- shot.png (image/png, artifact ID: 55555555-5555-4555-8555-555555555555)",
  };
  const messages = await enrichAttachmentMessages(
    {
      get: async () => ({
        id: "55555555-5555-4555-8555-555555555555",
        name: "shot.png",
        mimeType: "image/png",
        size: pngBytes.length,
      }),
      bytes: async () => pngBytes,
    },
    "owner-a",
    [message],
  );
  const content = messages[0].content as Array<Record<string, unknown>>;
  assert.equal(content.some((part) => part.type === "image"), false);
  assert.match(JSON.stringify(content), /not vision-capable/);
});

test("skips attachments from another workspace", async () => {
  const message = {
    id: "m2",
    role: "user" as const,
    content: "check file\n\nAttached files:\n- secret.pdf (application/pdf, artifact ID: 44444444-4444-4444-8444-444444444444)",
  };
  const messages = await enrichAttachmentMessages(
    {
      get: async () => {
        throw new Error("File not found");
      },
      bytes: async () => new Uint8Array(),
    },
    "owner-b",
    [message],
  );
  const text = (messages[0].content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("\n");
  assert.match(text, /not found in this workspace/);
});
