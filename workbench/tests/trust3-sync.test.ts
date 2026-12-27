import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const Trust3Sync = require("../deploy/tenant/trust3-sync.cjs") as {
  syncOnLogin(input: {
    email: string;
    password: string;
    existing?: { userId?: number; email?: string; owned?: boolean; keys?: unknown[] };
  }): Promise<{
    ok: boolean;
    record?: { userId: number; balance?: number; keys?: Array<{ apiKey: string; groupId: number }> };
    paidSubscription?: unknown;
  }>;
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("syncOnLogin links existing balance-backed Trust3 keys and creates missing catalog group keys", async () => {
  const envKeys = ["TRUST3_ADMIN_EMAIL", "TRUST3_ADMIN_PASSWORD", "TRUST3_SYNC", "TRUST3_API_BASE"] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const createdKeys: Array<{ name: string; group_id: number }> = [];
  const calls: string[] = [];
  try {
    process.env.TRUST3_ADMIN_EMAIL = "admin@example.test";
    process.env.TRUST3_ADMIN_PASSWORD = "secret";
    process.env.TRUST3_SYNC = "1";
    process.env.TRUST3_API_BASE = "https://trust3.test";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/api/v1/auth/login")) {
        return jsonResponse({ code: 0, data: { access_token: "admin-token", expires_in: 3600 } });
      }
      if (url.includes("/api/v1/admin/subscriptions")) {
        return jsonResponse({ code: 0, data: { items: [], total: 0, pages: 1 } });
      }
      if (url.endsWith("/api/v1/admin/users/27")) {
        return jsonResponse({ code: 0, data: { id: 27, balance: 630.4, status: "active" } });
      }
      if (url.includes("/api/v1/admin/users/27/api-keys?page=1&page_size=100")) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              { id: 67, key: "sk-claude-key", status: "active", group_id: 22, group: { id: 22, platform: "anthropic" } },
              { id: 68, key: "sk-gpt-key", status: "active", group_id: 23, group: { id: 23, platform: "openai" } },
              { id: 66, key: "sk-expired-trial", status: "active", group_id: 16, group: { id: 16, platform: "openai" } },
            ],
            total: 3,
            pages: 1,
          },
        });
      }
      if (url.endsWith("/api/v1/model-plaza/catalog")) {
        return jsonResponse({
          code: 0,
          data: {
            models: {
              "deepseek-flash": { model: "deepseek-flash", group_id: 15 },
              "claude-sonnet-5-6": { model: "claude-sonnet-5-6", group_id: 22 },
              "gpt-6-sol": { model: "gpt-6-sol", group_id: 23 },
            },
          },
        });
      }
      if (url.endsWith("/api/v1/admin/users/27/api-keys") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { name: string; group_id: number };
        createdKeys.push(body);
        return jsonResponse({
          code: 0,
          data: {
            id: 900,
            key: "sk-new-group-key",
            status: "active",
            group_id: body.group_id,
            group: { id: body.group_id, platform: "openai" },
          },
        });
      }
      return jsonResponse({ code: 404, message: `unexpected ${url}` }, 404);
    }) as typeof fetch;

    const result = await Trust3Sync.syncOnLogin({
      email: "3water@wearewer.com",
      password: "cloud-password",
      existing: { userId: 27, email: "3water@wearewer.com", owned: false },
    });

    assert.equal(result.ok, true);
    assert.equal(result.record?.balance, 630.4);
    assert.deepEqual(createdKeys, [{ name: "HyperCode Cloud 15", group_id: 15 }]);
    const keys = result.record?.keys ?? [];
    assert.deepEqual(
      keys.map((key) => key.groupId).sort((a, b) => a - b),
      [15, 22, 23],
    );
    assert.ok(keys.some((key) => key.apiKey === "sk-claude-key"));
    assert.ok(keys.some((key) => key.apiKey === "sk-gpt-key"));
    assert.ok(keys.some((key) => key.apiKey === "sk-new-group-key"));
    assert.ok(calls.some((call) => call.includes("/api/v1/model-plaza/catalog")));
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
