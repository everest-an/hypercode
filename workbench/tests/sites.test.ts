import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";
import { Sites } from "../apps/server/src/sites.ts";

test("sites publish multi-file versions, serve sandboxed previews and roll back", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-sites-"));
  const db = await createStore();
  const config: Config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    intelligenceApiKey: "test-project-key-never-sent",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  };
  const sites = new Sites(db, config);
  try {
    const first = await sites.publish("owner", {
      name: "demo",
      note: "first version",
      files: [
        { path: "index.html", bytes: Buffer.from("<!doctype html><h1>Version 1</h1><link rel=\"stylesheet\" href=\"./assets/app.css\">") },
        { path: "assets/app.css", bytes: Buffer.from("body { color: teal; }") },
      ],
    });
    assert.equal(first.name, "demo");
    assert.ok(first.previewUrl?.endsWith("/index.html"));
    const firstToken = first.versions[0].previewToken;

    const html = await sites.preview(firstToken, "index.html");
    assert.equal(html?.file.mimeType, "text/html");
    assert.match(Buffer.from(html?.bytes ?? []).toString(), /Version 1/);
    const css = await sites.preview(firstToken, "assets/app.css");
    assert.equal(css?.file.mimeType, "text/css");
    assert.match(Buffer.from(css?.bytes ?? []).toString(), /teal/);

    const second = await sites.publish("owner", {
      name: "demo",
      note: "second version",
      files: [
        { path: "index.html", bytes: Buffer.from("<!doctype html><h1>Version 2</h1><script src=\"./app.js\"></script>") },
        { path: "app.js", bytes: Buffer.from("console.log('v2')") },
      ],
    });
    assert.equal(second.id, first.id);
    assert.equal(second.versions.length, 2);
    assert.equal(second.versions[0].note, "second version");
    assert.notEqual(second.activeVersionId, first.activeVersionId);
    assert.match(second.previewUrl ?? "", /\/index\.html$/);
    assert.match(Buffer.from((await sites.preview(second.versions[0].previewToken, "index.html"))?.bytes ?? []).toString(), /Version 2/);
    assert.match(Buffer.from((await sites.preview(firstToken, "index.html"))?.bytes ?? []).toString(), /Version 1/);

    const rolledBack = await sites.rollback("owner", first.id, first.activeVersionId);
    assert.equal(rolledBack.activeVersionId, first.activeVersionId);
    assert.match(rolledBack.previewUrl ?? "", new RegExp(firstToken));
    assert.equal((await sites.preview(firstToken, ""))?.file.path, "index.html");

    const app = await createApp(db, { ...config, dataDir: join(directory, "app") });
    t.after(() => app.agent.stop());
    const published = await app.agent.sites?.publish("owner", {
      name: "route-demo",
      files: [{ path: "index.html", bytes: Buffer.from("<h1>Route preview</h1>") }],
    });
    if (!published?.previewUrl) throw new Error("Expected a published site preview URL");
    const preview = new URL(published.previewUrl);
    const response = await app.app.request(preview.pathname + preview.search);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(response.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
    assert.match(response.headers.get("content-security-policy") ?? "", /connect-src 'none'/);
    assert.equal(await response.text(), "<h1>Route preview</h1>");

    await sites.removeOwner("owner");
    assert.deepEqual(await sites.list("owner"), []);
    assert.equal(await sites.preview(firstToken, "index.html"), undefined);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
