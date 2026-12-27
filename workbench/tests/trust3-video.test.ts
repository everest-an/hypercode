import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createStore } from "../apps/server/src/db.ts";
import type { Files } from "../apps/server/src/files.ts";
import { generateSeedanceVideo } from "../apps/server/src/video-tools.ts";
import { resetTrust3CatalogCacheForTests } from "../apps/server/src/trust3-catalog.ts";

test("Seedance video generation polls the task, downloads with the Trust3 key, and saves to Files", async () => {
  const calls: Array<{ method: string; url: string; auth?: string; body: Record<string, unknown> }> = [];
  let polls = 0;
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    calls.push({
      method: request.method ?? "GET",
      url: request.url ?? "",
      auth: request.headers.authorization,
      body,
    });
    const send = (status: number, contentType: string, payload: string | Buffer) => {
      response.writeHead(status, { "Content-Type": contentType });
      response.end(payload);
    };
    if (request.method === "POST" && request.url === "/api/v3/contents/generations/tasks") {
      send(200, "application/json", JSON.stringify({ id: "task-1" }));
      return;
    }
    if (request.method === "GET" && request.url === "/api/v3/contents/generations/tasks/task-1") {
      polls += 1;
      if (polls === 1) {
        send(200, "application/json", JSON.stringify({ id: "task-1", status: "running" }));
        return;
      }
      send(
        200,
        "application/json",
        JSON.stringify({
          id: "task-1",
          status: "succeeded",
          model: "seeddance-2.0-mini",
          duration: 5,
          resolution: "720p",
          ratio: "16:9",
          output_format: "mp4",
          content: { video_url: "/storage/video.mp4" },
        }),
      );
      return;
    }
    if (request.method === "GET" && request.url === "/storage/video.mp4") {
      send(200, "video/mp4", Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]));
      return;
    }
    send(404, "application/json", JSON.stringify({ error: { message: "not found" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  const envKeys = [
    "TOKEN_ENCRYPTION_KEY",
    "TRUST3_UPSTREAM_BASE_URL",
    "TRUST3_CATALOG_URL",
    "VIDEO_GENERATION_POLL_MS",
    "VIDEO_GENERATION_MAX_WAIT_MS",
  ] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const db = await createStore();
  try {
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TRUST3_UPSTREAM_BASE_URL = `${origin}/v1`;
    process.env.TRUST3_CATALOG_URL = `data:application/json;base64,${Buffer.from(
      JSON.stringify({
        data: {
          models: {
            "seeddance-2.0-mini": {
              model: "seeddance-2.0-mini",
              group_id: 15,
              modality: "video",
            },
          },
        },
      }),
    ).toString("base64")}`;
    process.env.VIDEO_GENERATION_POLL_MS = "500";
    process.env.VIDEO_GENERATION_MAX_WAIT_MS = "5000";
    resetTrust3CatalogCacheForTests();

    const owner = "u-video-owner";
    const email = "video@example.test";
    await db.upsertAccount({
      email,
      owner,
      accessKeyHash: "8".repeat(64),
      plan: "free",
    });
    await db.setAccountTrust3(email, owner, {
      keyCipher: null,
      keysCipher: "will-be-replaced",
      groupId: 15,
      expiresAt: null,
    });
    // Store a properly encrypted multi-key record the same way the admin route does.
    const { encryptSecret } = await import("../packages/integrations/src/vault.ts");
    await db.setAccountTrust3(email, owner, {
      keyCipher: null,
      keysCipher: encryptSecret(
        JSON.stringify([{ apiKey: "sk-video-group15", groupId: 15, platform: "openai" }]),
        process.env.TOKEN_ENCRYPTION_KEY,
      ),
      groupId: 15,
      expiresAt: null,
    });

    const imported: Array<{ owner: string; name: string; mimeType: string; size: number }> = [];
    const files = {
      importUpload: async (
        importOwner: string,
        name: string,
        mimeType: string,
        bytes: Uint8Array,
        source: string,
      ) => {
        imported.push({ owner: importOwner, name, mimeType, size: bytes.length });
        return {
          id: "file-video-1",
          name,
          mimeType,
          size: bytes.length,
          url: "http://example.test/api/files/file-video-1/content",
          kind: "file",
          pageCount: 0,
          createdAt: new Date().toISOString(),
          source,
        };
      },
    } as unknown as Files;

    const result = await generateSeedanceVideo({
      store: db,
      files,
      owner,
      prompt: "A golden dragon flying over misty mountains",
      model: "seeddance-2.0-mini",
      duration: 5,
      aspect: "16:9",
      resolution: "720p",
    });
    assert.equal(result.ok, true);
    assert.equal(result.taskId, "task-1");
    assert.equal(result.file.mimeType, "video/mp4");
    assert.equal(imported.length, 1);
    assert.equal(imported[0]?.owner, owner);
    assert.equal(imported[0]?.size, 12);
    assert.match(imported[0]?.name ?? "", /\.mp4$/);
    const submit = calls.find((call) => call.method === "POST");
    assert.ok(submit);
    assert.equal(submit.auth, "Bearer sk-video-group15");
    assert.equal(submit.body.model, "seeddance-2.0-mini");
    assert.equal(submit.body.duration, 5);
    assert.equal(submit.body.ratio, "16:9");
    assert.equal(submit.body.resolution, "720p");
    const download = calls.find((call) => call.url === "/storage/video.mp4");
    assert.ok(download);
    assert.equal(download.auth, "Bearer sk-video-group15");
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetTrust3CatalogCacheForTests();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});
