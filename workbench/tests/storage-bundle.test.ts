import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore } from "../apps/server/src/db.ts";

test("storage quota, account reporting, and bundle export/import roundtrip", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-storage-bundle-"));
  const db = await createStore();
  try {
    const config: Config = {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "sample",
      intelligenceApiKey: "test-project-key-never-sent",
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: ["http://localhost:8081"],
      freeStorageBytes: 1024 * 1024,
      paidStorageBytes: 1024 * 1024,
    };
    const { app, files: filesService } = await createApp(db, config);
    const session = await app.request("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(session.status, 200);
    const token = (await session.json()).token as string;
    const headers = { Authorization: `Bearer ${token}` };
    const upload = async (name: string, text: string) => {
      const form = new FormData();
      form.append("file", new File([text], name, { type: "text/plain" }));
      return app.request("/api/files", { method: "POST", headers, body: form });
    };
    // The sample workspace seeds PDFs on sign-in; clear them so quota assertions stay small.
    await filesService.removeOwner("local-user");
    config.freeStorageBytes = 25;
    config.paidStorageBytes = 50;

    let response = await upload("a.txt", "0123456789");
    assert.equal(response.status, 201);
    response = await upload("b.txt", "0123456789");
    assert.equal(response.status, 201);
    response = await upload("c.txt", "0123456789");
    assert.equal(response.status, 413);
    assert.match(await response.text(), /Storage limit reached/);

    response = await app.request("/api/account", { headers });
    let account = await response.json();
    assert.deepEqual(account.storage, { usedBytes: 20, limitBytes: 25, exceeded: false });

    await db.setQuota("local-user", "paid", 5000, 20_000_000);
    await db.setQuota("tenant", "paid", 5000, 20_000_000);
    response = await upload("c.txt", "0123456789");
    assert.equal(response.status, 201);
    response = await app.request("/api/account", { headers });
    account = await response.json();
    assert.deepEqual(account.storage, { usedBytes: 30, limitBytes: 50, exceeded: false });

    const bundle = await app.request("/api/account/export/bundle", { headers });
    assert.equal(bundle.status, 200);
    assert.match(bundle.headers.get("content-type") ?? "", /application\/gzip/);
    assert.match(bundle.headers.get("content-disposition") ?? "", /\.tar\.gz/);
    const bytes = new Uint8Array(await bundle.arrayBuffer());
    assert.ok(bytes.length > 512);

    config.paidStorageBytes = 100;
    const imported = await app.request("/api/account/import/bundle", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/gzip" },
      body: bytes,
    });
    assert.equal(imported.status, 200);
    assert.deepEqual(await imported.json(), {
      format: "hypercode-export/v1",
      files: 3,
      bytes: 30,
    });
    const files = await db.list<{ name: string; size: number }>("local-user", "files");
    assert.deepEqual(
      files.map((file) => file.name).sort(),
      ["a.txt", "a.txt", "b.txt", "b.txt", "c.txt", "c.txt"],
    );

    config.paidStorageBytes = 50;
    const rejected = await app.request("/api/account/import/bundle", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/gzip" },
      body: bytes,
    });
    assert.equal(rejected.status, 413);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
