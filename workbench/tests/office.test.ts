import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { mimeForName } from "../apps/server/src/files.ts";
import { extractOfficeText, officePreviewKind } from "../apps/server/src/office.ts";
import { createZip } from "../apps/server/src/zip.ts";

function zip(files: Record<string, string>) {
  return createZip(Object.entries(files).map(([path, value]) => ({ path, bytes: Buffer.from(value) })));
}

test("office previews extract text from DOCX, PPTX and XLSX archives", () => {
  const docx = zip({
    "word/document.xml":
      "<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space=\"preserve\"> World</w:t></w:r></w:p>" +
      "<w:p><w:r><w:t>Second &amp; line</w:t></w:r></w:p></w:body></w:document>",
  });
  assert.equal(officePreviewKind("report.docx", "application/octet-stream"), "docx");
  const docxText = extractOfficeText("report.docx", "application/octet-stream", docx);
  assert.equal(docxText?.kind, "docx");
  assert.match(docxText?.text ?? "", /Hello World/);
  assert.match(docxText?.text ?? "", /Second & line/);

  const pptx = zip({
    "ppt/slides/slide1.xml":
      "<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide One</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
    "ppt/slides/slide2.xml":
      "<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Two</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
  });
  const pptxText = extractOfficeText(
    "deck.pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    pptx,
  );
  assert.equal(pptxText?.kind, "pptx");
  assert.match(pptxText?.text ?? "", /Slide 1\nSlide One/);
  assert.match(pptxText?.text ?? "", /Slide 2\nSlide Two/);

  const xlsx = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Data" sheetId="1"/></sheets></workbook>',
    "xl/sharedStrings.xml":
      "<sst><si><t>Name</t></si><si><t>Value</t></si><si><t>Alice</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c></row></sheetData></worksheet>',
  });
  const xlsxText = extractOfficeText("sheet.xlsx", "application/octet-stream", xlsx);
  assert.equal(xlsxText?.kind, "xlsx");
  assert.match(xlsxText?.text ?? "", /Data\nName\tValue\nAlice\t42/);
});

test("MIME detection maps common office, media and image extensions", () => {
  assert.equal(mimeForName("a.pdf"), "application/pdf");
  assert.equal(mimeForName("a.doc"), "application/msword");
  assert.equal(mimeForName("a.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(mimeForName("a.ppt"), "application/vnd.ms-powerpoint");
  assert.equal(mimeForName("a.pptx"), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.equal(mimeForName("a.xls"), "application/vnd.ms-excel");
  assert.equal(mimeForName("a.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(mimeForName("a.png"), "image/png");
  assert.equal(mimeForName("a.mp4"), "video/mp4");
  assert.equal(mimeForName("a.mov"), "video/quicktime");
  assert.equal(mimeForName("a.mp3"), "audio/mpeg");
  assert.equal(mimeForName("a.m4a"), "audio/mp4");
  assert.equal(mimeForName("a.wav"), "audio/wav");
  assert.equal(mimeForName("a.zip"), "application/zip");
});

test("GET /api/files/:id/text previews uploaded Office and text files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-office-"));
  const db = await createStore();
  const server = await createApp(db, {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    intelligenceApiKey: "test-project-key-never-sent",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  });
  try {
    const session = await server.auth.issue("owner");
    const headers = { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" };
    const docx = zip({
      "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Route office preview</w:t></w:r></w:p></w:body></w:document>",
    });
    const office = await server.files.importUpload(
      "owner",
      "report.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      docx,
      "Uploaded by you",
    );
    const officeResponse = await server.app.request(`/api/files/${office.id}/text`, { headers });
    assert.equal(officeResponse.status, 200);
    const officeBody = (await officeResponse.json()) as { kind: string; text: string };
    assert.equal(officeBody.kind, "docx");
    assert.match(officeBody.text, /Route office preview/);

    const plain = await server.files.importUpload(
      "owner",
      "notes.txt",
      "text/plain",
      Buffer.from("Plain preview text"),
      "Uploaded by you",
    );
    const plainResponse = await server.app.request(`/api/files/${plain.id}/text`, { headers });
    assert.equal(plainResponse.status, 200);
    assert.deepEqual(await plainResponse.json(), { kind: "text", text: "Plain preview text" });

    const binary = await server.files.importUpload(
      "owner",
      "photo.png",
      "image/png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      "Uploaded by you",
    );
    const binaryResponse = await server.app.request(`/api/files/${binary.id}/text`, { headers });
    assert.equal(binaryResponse.status, 422);

    const legacy = await server.files.importUpload(
      "owner",
      "legacy.doc",
      "application/octet-stream",
      Buffer.from("legacy word document"),
      "Uploaded by you",
    );
    assert.equal(legacy.mimeType, "application/msword");
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
