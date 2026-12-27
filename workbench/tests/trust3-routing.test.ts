import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../apps/server/src/app.ts";
import { createStore } from "../apps/server/src/db.ts";
import { decryptSecret } from "../packages/integrations/src/vault.ts";
import { resetTrust3CatalogCacheForTests } from "../apps/server/src/trust3-catalog.ts";

type FakeCall = { authorization?: string; body: Record<string, unknown> };
type FakeMode = { current: "ok" | "403" | "503" };

async function fakeUpstream(label: string) {
  const calls: FakeCall[] = [];
  const mode: FakeMode = { current: "ok" };
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* empty body */
    }
    calls.push({ authorization: request.headers.authorization, body });
    const send = (status: number, contentType: string, payload: string) => {
      response.writeHead(status, { "Content-Type": contentType });
      response.end(payload);
    };
    if (mode.current === "403") {
      send(403, "application/json", JSON.stringify({ error: { code: "INSUFFICIENT_BALANCE" } }));
      return;
    }
    if (mode.current === "503") {
      send(503, "application/json", JSON.stringify({ error: { message: "fixture unavailable" } }));
      return;
    }
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    if (body.stream === true) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${label}-stream` } }] })}\n\n`,
      );
      response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    send(
      200,
      "application/json",
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: `${label}-ok` } }],
        usage,
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    calls,
    mode,
    base: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("shared accounts route model calls through their active Trust3 key with platform fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hc-trust3-route-"));
  const db = await createStore();
  const encryptionKey = Buffer.alloc(32, 9).toString("base64");
  const trust3 = await fakeUpstream("trust3");
  const platform = await fakeUpstream("platform");
  const envKeys = [
    "INTERNAL_LLM_TOKEN",
    "PROVISION_ADMIN_TOKEN",
    "TOKEN_ENCRYPTION_KEY",
    "LLM_UPSTREAM_BASE_URL",
    "LLM_UPSTREAM_API_KEY",
    "OPENAI_API_KEY",
    "TRUST3_UPSTREAM_BASE_URL",
    "TRUST3_API_KEY",
    "TRUST3_USER_ROUTING",
    "TRUST3_USER_FIRST",
    "TRUST3_CATALOG_URL",
  ] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  try {
    process.env.INTERNAL_LLM_TOKEN = "internal-route-token";
    process.env.PROVISION_ADMIN_TOKEN = "provision-route-token";
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey;
    process.env.LLM_UPSTREAM_BASE_URL = platform.base;
    process.env.LLM_UPSTREAM_API_KEY = "sk-platform-key";
    process.env.OPENAI_API_KEY = "sk-openai-ignored";
    process.env.TRUST3_UPSTREAM_BASE_URL = trust3.base;
    process.env.TRUST3_CATALOG_URL = `data:application/json;base64,${Buffer.from(
      JSON.stringify({
        data: {
          models: {
            "claude-sonnet-5-6": { model: "claude-sonnet-5-6", group_id: 22 },
            "gpt-6-sol": { model: "gpt-6-sol", group_id: 23 },
            "deepseek-flash": { model: "deepseek-flash", group_id: 15 },
          },
        },
      }),
    ).toString("base64")}`;
    resetTrust3CatalogCacheForTests();
    delete process.env.TRUST3_API_KEY;
    delete process.env.TRUST3_USER_ROUTING;
    delete process.env.TRUST3_USER_FIRST;

    const { app } = await createApp(db, {
      mode: "sample",
      port: 8787,
      host: "127.0.0.1",
      publicUrl: "http://localhost:8787",
      dataDir: directory,
      agentBackend: "sample",
      threadsMode: "local",
      encryptionKey,
      googleRedirectUri: "http://localhost:8787/api/google/callback",
      allowedOrigins: ["http://localhost:8081"],
    });

    const owner = "u-route-owner";
    await db.upsertAccount({
      email: "route@example.test",
      owner,
      accessKeyHash: "c".repeat(64),
      plan: "free",
    });

    const secretHeaders = {
      "Content-Type": "application/json",
      "x-provision-secret": "provision-route-token",
    };
    const link = (body: unknown, headers: Record<string, string> = secretHeaders) =>
      app.request("/api/admin/accounts/trust3", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    const unauthorized = await link(
      { email: "route@example.test", owner, trust3ApiKey: "sk-user-trust3-key" },
      { "Content-Type": "application/json", "x-provision-secret": "wrong" },
    );
    assert.equal(unauthorized.status, 401);

    const linked = await link({
      email: "route@example.test",
      owner,
      trust3ApiKey: "sk-user-trust3-key",
      trust3GroupId: 16,
      trust3ExpiresAt: "2030-01-01T00:00:00+08:00",
    });
    assert.equal(linked.status, 200);
    assert.deepEqual(await linked.json(), {
      ok: true,
      linked: true,
      expiresAt: "2029-12-31T16:00:00.000Z",
    });
    const stored = await db.accountTrust3(owner);
    assert.ok(stored?.keyCipher);
    assert.notEqual(stored.keyCipher, "sk-user-trust3-key");
    assert.equal(decryptSecret(stored.keyCipher, encryptionKey), "sk-user-trust3-key");

    // Re-upserting the same account must keep the linked key; a new owner must not inherit it.
    await db.upsertAccount({
      email: "route@example.test",
      owner,
      accessKeyHash: "d".repeat(64),
    });
    assert.equal((await db.accountTrust3(owner))?.keyCipher, stored.keyCipher);

    const chat = (body: Record<string, unknown>, chatOwner = owner) =>
      app.request("/internal/llm/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-hypercode-internal": "internal-route-token",
          "x-hypercode-owner": chatOwner,
        },
        body: JSON.stringify(body),
      });
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));

    // 1. Default route prefers the lower-latency platform upstream while the user has quota.
    const usageBefore = (await db.quotaStatus(owner, monthStart)).usedRequests;
    const first = await chat({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).choices[0].message.content, "platform-ok");
    assert.equal(platform.calls.length, 1);
    assert.equal(platform.calls[0].authorization, "Bearer sk-platform-key");
    assert.equal(trust3.calls.length, 0);
    assert.equal((await db.quotaStatus(owner, monthStart)).usedRequests, usageBefore + 1);

    // 2. Streaming requests keep include_usage and stream through the platform route.
    platform.calls.length = 0;
    const streamed = await chat({
      model: "deepseek-flash",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(streamed.status, 200);
    assert.match(await streamed.text(), /platform-stream/);
    assert.equal(
      (platform.calls[0].body.stream_options as { include_usage?: boolean } | undefined)
        ?.include_usage,
      true,
    );
    assert.equal(trust3.calls.length, 0);

    // 3. A platform rejection falls back to the user's active Trust3 key.
    platform.mode.current = "403";
    platform.calls.length = 0;
    trust3.calls.length = 0;
    const fallback = await chat({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(fallback.status, 200);
    assert.equal((await fallback.json()).choices[0].message.content, "trust3-ok");
    assert.equal(platform.calls.length, 1);
    assert.equal(trust3.calls.length, 1);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-user-trust3-key");

    // 4. Streaming requests also fall back when the platform route fails before streaming starts.
    platform.mode.current = "503";
    platform.calls.length = 0;
    trust3.calls.length = 0;
    const streamFallback = await chat({
      model: "deepseek-flash",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(streamFallback.status, 200);
    assert.match(await streamFallback.text(), /trust3-stream/);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-user-trust3-key");
    assert.equal(
      (trust3.calls[0].body.stream_options as { include_usage?: boolean } | undefined)
        ?.include_usage,
      true,
    );

    // 5. Expired Trust3 access is skipped: with the platform down the call fails without calling Trust3.
    trust3.mode.current = "ok";
    trust3.calls.length = 0;
    platform.calls.length = 0;
    const expired = await link({
      email: "route@example.test",
      owner,
      trust3ApiKey: "sk-user-trust3-key",
      trust3GroupId: 16,
      trust3ExpiresAt: "2020-01-01T00:00:00Z",
    });
    assert.equal(expired.status, 200);
    platform.mode.current = "503";
    const expiredChat = await chat({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(expiredChat.status, 503);
    assert.equal(trust3.calls.length, 0);
    assert.equal(platform.calls.length, 1);
    platform.mode.current = "ok";

    // 5b. Restoration link; exhausting the platform quota routes only to the user's Trust3 key.
    const restored = await link({
      email: "route@example.test",
      owner,
      trust3ApiKey: "sk-user-trust3-key",
      trust3GroupId: 16,
      trust3ExpiresAt: "2030-01-01T00:00:00Z",
    });
    assert.equal(restored.status, 200);
    await db.setQuota(owner, "free", 1, 1);
    platform.calls.length = 0;
    trust3.calls.length = 0;
    const overQuotaDefault = await chat({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(overQuotaDefault.status, 200);
    assert.equal((await overQuotaDefault.json()).choices[0].message.content, "trust3-ok");
    assert.equal(platform.calls.length, 0);
    assert.equal(trust3.calls.length, 1);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-user-trust3-key");
    await db.setQuota(owner, "free", 200, 500_000);

    // 6. Different accounts keep isolated Trust3 keys on fallback.
    await db.upsertAccount({
      email: "other@example.test",
      owner: "u-other-owner",
      accessKeyHash: "e".repeat(64),
    });
    const otherLink = await link({
      email: "other@example.test",
      owner: "u-other-owner",
      trust3ApiKey: "sk-other-trust3-key",
      trust3GroupId: 18,
      trust3ExpiresAt: "2030-01-01T00:00:00Z",
    });
    assert.equal(otherLink.status, 200);
    platform.mode.current = "503";
    trust3.calls.length = 0;
    platform.calls.length = 0;
    const otherChat = await chat(
      { model: "deepseek-flash", messages: [{ role: "user", content: "hi" }] },
      "u-other-owner",
    );
    assert.equal(otherChat.status, 200);
    assert.equal(trust3.calls.length, 1);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-other-trust3-key");
    platform.mode.current = "ok";

    // 6a. TRUST3_USER_FIRST=1 restores Trust3-first ordering for default routes.
    process.env.TRUST3_USER_FIRST = "1";
    platform.calls.length = 0;
    trust3.calls.length = 0;
    const legacyOrder = await chat({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(legacyOrder.status, 200);
    assert.equal((await legacyOrder.json()).choices[0].message.content, "trust3-ok");
    assert.equal(trust3.calls.length, 1);
    assert.equal(platform.calls.length, 0);
    delete process.env.TRUST3_USER_FIRST;

    // 6b. Balance-backed multi-key links route each model to its Trust3 group key.
    await db.upsertAccount({
      email: "multi@example.test",
      owner: "u-multi-owner",
      accessKeyHash: "f".repeat(64),
    });
    const multiLinked = await link({
      email: "multi@example.test",
      owner: "u-multi-owner",
      trust3GroupId: 22,
      trust3ExpiresAt: null,
      trust3Keys: [
        { apiKey: "sk-claude-group22", groupId: 22, platform: "anthropic" },
        { apiKey: "sk-gpt-group23", groupId: 23, platform: "openai" },
        { apiKey: "sk-default-group15", groupId: 15, platform: "openai" },
      ],
    });
    assert.equal(multiLinked.status, 200);
    assert.ok((await db.accountTrust3("u-multi-owner"))?.keysCipher);
    const trust3Chat = (body: Record<string, unknown>) =>
      app.request("/internal/llm/trust3/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-hypercode-internal": "internal-route-token",
          "x-hypercode-owner": "u-multi-owner",
        },
        body: JSON.stringify(body),
      });
    trust3.calls.length = 0;
    const claude = await trust3Chat({
      model: "claude-sonnet-5-6",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(claude.status, 200);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-claude-group22");
    trust3.calls.length = 0;
    const gpt = await trust3Chat({
      model: "gpt-6-sol",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(gpt.status, 200);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-gpt-group23");

    // 6c. Exhausting the free platform quota must not block calls billed to the user's own Trust3 balance.
    await db.setQuota("u-multi-owner", "free", 1, 1);
    trust3.calls.length = 0;
    const overQuota = await trust3Chat({
      model: "claude-sonnet-5-6",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(overQuota.status, 200);
    assert.equal(trust3.calls.length, 1);
    assert.equal(trust3.calls[0].authorization, "Bearer sk-claude-group22");

    // 7. Clearing a link removes the stored key; calls continue on the platform route.
    const cleared = await link({
      email: "route@example.test",
      owner,
      trust3ApiKey: null,
      trust3GroupId: null,
      trust3ExpiresAt: null,
    });
    assert.equal(cleared.status, 200);
    assert.equal((await db.accountTrust3(owner))?.keyCipher, null);
    platform.calls.length = 0;
    trust3.calls.length = 0;
    const afterClear = await chat({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(afterClear.status, 200);
    assert.equal(platform.calls.length, 1);
    assert.equal(trust3.calls.length, 0);
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetTrust3CatalogCacheForTests();
    await Promise.all([trust3.close(), platform.close()]);
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
