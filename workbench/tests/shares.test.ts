import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";

test("file share links create, resolve publicly, expire and revoke", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hypercode-shares-"));
  const db = await createStore();
  const config = {
    mode: "sample" as const,
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample" as const,
    intelligenceApiKey: "test-project-key-never-sent",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: [],
  };
  const server = await createApp(db, config);
  try {
    const file = await server.files.importUpload(
      "owner",
      "notes.md",
      "text/markdown",
      Buffer.from("# Shared notes\n\nHello"),
      "Test upload",
    );
    const session = await server.auth.issue("owner");
    const headers = {
      Authorization: `Bearer ${session.token}`,
      "Content-Type": "application/json",
    };
    const createResponse = await server.app.request(`/api/files/${file.id}/shares`, {
      method: "POST",
      headers,
      body: JSON.stringify({ expiresInDays: 7 }),
    });
    assert.equal(createResponse.status, 201);
    const created = (await createResponse.json()) as {
      id: string;
      url: string;
      fileName: string;
      expired: boolean;
    };
    assert.equal(created.fileName, "notes.md");
    assert.equal(created.expired, false);
    assert.match(created.url, /\/api\/share\/[a-f0-9]{48}$/);
    const token = new URL(created.url).pathname.split("/").at(-1);
    assert.ok(token);

    const listResponse = await server.app.request(`/api/files/${file.id}/shares`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(listResponse.status, 200);
    const listed = (await listResponse.json()) as { id: string }[];
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, created.id);

    const publicResponse = await server.app.request(`/api/share/${token}`);
    assert.equal(publicResponse.status, 200);
    assert.match(publicResponse.headers.get("content-type") ?? "", /text\/markdown/);
    assert.equal(await publicResponse.text(), "# Shared notes\n\nHello");

    const stored = (await db.list<{ id: string; token: string; expiresAt: string }>(
      "owner",
      "shares",
    )).find((share) => share.id === created.id);
    assert.ok(stored);
    await db.put("owner", "shares", {
      ...stored,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const expiredResponse = await server.app.request(`/api/share/${token}`);
    assert.equal(expiredResponse.status, 410);
    const expiredList = (await (
      await server.app.request(`/api/files/${file.id}/shares`, {
        headers: { Authorization: `Bearer ${session.token}` },
      })
    ).json()) as { expired: boolean }[];
    assert.equal(expiredList[0]?.expired, true);

    const revokeResponse = await server.app.request(`/api/shares/${created.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.token}` },
    });
    assert.equal(revokeResponse.status, 200);
    const afterRevoke = await server.app.request(`/api/share/${token}`);
    assert.equal(afterRevoke.status, 404);
  } finally {
    await server.agent.stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
