import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EventType } from "@ag-ui/core";
import { lastValueFrom, toArray } from "rxjs";
import { createApp } from "../apps/server/src/app.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { ConversationAgent } from "../apps/server/src/engine/conversation.ts";
import type { AgentService } from "../apps/server/src/engine/service.ts";
import type { ActionProposal, Artifact, Workspace } from "../packages/domain/src/index.ts";

let db: Store,
  app: Awaited<ReturnType<typeof createApp>>["app"],
  agent: AgentService,
  config: Config,
  token: string,
  directory: string;
const headers = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "hypercode-api-"));
  db = await createStore();
  config = {
    mode: "sample",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: directory,
    agentBackend: "sample",
    intelligenceApiKey: "test-project-key-never-sent",
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    allowedOrigins: ["http://localhost:8081"],
  };
  ({ app, agent } = await createApp(db, config));
  const response = await app.request("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 200);
  token = (await response.json()).token;
});
after(async () => {
  await db.close();
  await rm(directory, { recursive: true, force: true });
});

test("API protects private data and rejects unrelated web origins", async () => {
  assert.equal((await app.request("/api/workspace")).status, 401);
  assert.equal(
    (
      await app.request("/api/workspace", {
        headers: { ...headers(), Origin: "https://unrelated.example" },
      })
    ).status,
    403,
  );
});
test("the internal LLM gateway rejects callers without its secret", async () => {
  process.env.INTERNAL_LLM_TOKEN = "test-internal-gateway-token";
  try {
    assert.equal((await app.request("/internal/llm/v1/quota")).status, 401);
    assert.equal(
      (
        await app.request("/internal/llm/v1/quota", {
          headers: { "x-hypercode-internal": "test-internal-gateway-token" },
        })
      ).status,
      200,
    );
  } finally {
    delete process.env.INTERNAL_LLM_TOKEN;
  }
});
test("sample workspace serves a real PDF and filling creates a new version", async () => {
  const response = await app.request("/api/workspace", { headers: headers() });
  assert.equal(response.status, 200);
  const workspace: Workspace = await response.json();
  assert.equal(workspace.mode, "sample");
  assert.equal(workspace.mail.length, 4);
  const original = workspace.files[0];
  assert.equal(original.pageCount, 2);
  const signed = await app.request(original.url);
  assert.equal(signed.headers.get("content-type"), "application/pdf");
  const bytes = new Uint8Array(await signed.arrayBuffer());
  assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), "%PDF-");
  const fill = await app.request(`/api/files/${original.id}/fill`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      fields: { participant_name: "Sample Student", permission_granted: true },
    }),
  });
  assert.equal(fill.status, 201);
  const output: Artifact = await fill.json();
  assert.notEqual(output.id, original.id);
  assert.equal(output.parentId, original.id);
  assert.equal(output.fields?.find((f) => f.name === "participant_name")?.value, "Sample Student");
  const unchanged = await app.request(original.url);
  assert.deepEqual(new Uint8Array(await unchanged.arrayBuffer()), bytes);
  const forged = new URL(original.url);
  forged.searchParams.set("owner", "another-user");
  assert.equal((await app.request(forged.toString())).status, 403);
});
test("shared paid access downgrades when its billing period expires", async () => {
  const expired = new Date(Date.now() - 60_000).toISOString();
  await db.upsertAccount({
    email: "expired@example.com",
    owner: "u-expired-plan",
    accessKeyHash: "a".repeat(64),
    plan: "paid",
    expiresAt: expired,
  });
  assert.equal((await db.accountByOwner("u-expired-plan"))?.plan, "free");
  assert.equal((await db.listPaidAccountOwners()).includes("u-expired-plan"), false);
  await db.upsertAccount({
    email: "current@example.com",
    owner: "u-current-plan",
    accessKeyHash: "b".repeat(64),
    plan: "paid",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal((await db.accountByOwner("u-current-plan"))?.plan, "paid");
  assert.equal((await db.listPaidAccountOwners()).includes("u-current-plan"), true);
});
test("file uploads keep photos and generic files with their MIME type", async () => {
  const photo = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
    0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
    0x15, 0xc4, 0x89,
  ]);
  const form = new FormData();
  form.append("file", new Blob([photo], { type: "image/png" }), "photo.png");
  const uploaded = await app.request("/api/files", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(uploaded.status, 201);
  const artifact: Artifact = await uploaded.json();
  assert.equal(artifact.name, "photo.png");
  assert.equal(artifact.mimeType, "image/png");
  assert.equal(artifact.kind, "image");
  assert.equal(artifact.pageCount, 0);
  const content = await app.request(artifact.url);
  assert.equal(content.status, 200);
  assert.equal(content.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await content.arrayBuffer()), photo);
});
test("HTML artifacts get a signed sandboxed preview while downloads stay octet-stream", async () => {
  const html = "<!doctype html><h1>Preview OK</h1><script>document.body.dataset.ready='1'</script>";
  const form = new FormData();
  form.append("file", new Blob([html], { type: "text/html" }), "site.html");
  const uploaded = await app.request("/api/files", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(uploaded.status, 201);
  const artifact: Artifact = await uploaded.json();
  assert.equal(artifact.mimeType, "application/octet-stream");
  assert.ok(artifact.previewUrl, "HTML artifacts expose a previewUrl");
  const download = await app.request(artifact.url);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  const preview = await app.request(artifact.previewUrl!);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-type") ?? "", /text\/html/);
  assert.match(preview.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
  assert.match(preview.headers.get("content-security-policy") ?? "", /connect-src 'none'/);
  assert.match(
    preview.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'self' http:\/\/localhost:8081 http:\/\/localhost:8787/,
  );
  assert.equal(await preview.text(), html);
  assert.equal(
    (await app.request(`/api/files/${artifact.id}/preview`)).status,
    401,
    "preview requires a signed or authenticated request",
  );
  const form2 = new FormData();
  form2.append("file", new Blob(["plain text"], { type: "text/plain" }), "notes.txt");
  const plain: Artifact = await (
    await app.request("/api/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form2,
    })
  ).json();
  assert.equal(plain.previewUrl, undefined);
  const attachment = await app.request(`${plain.url}&download=1`);
  assert.equal(attachment.status, 200);
  assert.match(attachment.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.equal(
    (
      await app.request(`/api/files/${plain.id}/preview`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status,
    404,
  );
});

test("reviewed sample email persists a receipt, then revocation blocks another proposal", async () => {
  const propose = () =>
    app.request("/api/actions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        kind: "email.send",
        data: {
          to: ["sample@example.com"],
          subject: "Permission slip",
          body: "Here is the sample form.",
        },
      }),
    });
  const proposal: ActionProposal = await (await propose()).json();
  assert.equal(proposal.status, "awaiting_review");
  const denied = await app.request(`/api/actions/${proposal.id}/decide`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ hash: proposal.hash, decision: "deny" }),
  });
  assert.equal((await denied.json()).status, "denied");
  const approved: ActionProposal = await (await propose()).json();
  const result = await app.request(`/api/actions/${approved.id}/decide`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ hash: approved.hash, decision: "approve" }),
  });
  const saved: ActionProposal = await result.json();
  assert.equal(saved.status, "succeeded");
  assert.match(saved.result ?? "", /local sent mail/);
  const pending: ActionProposal = await (await propose()).json();
  await app.request("/api/google/disconnect", { method: "POST", headers: headers(), body: "{}" });
  const revoked = await app.request(`/api/actions/${pending.id}/decide`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ hash: pending.hash, decision: "approve" }),
  });
  assert.equal(revoked.status, 409);
});
test("missing browser setup is explicit rather than a fictional browser session", async () => {
  const response = await app.request("/api/browsers", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ url: "https://example.com" }),
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /not configured/);
});
test("calendar ranges and complete sample mail threads survive navigation", async () => {
  await app.request("/api/google/connect", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ capability: "read" }),
  });
  const calendars = await app.request("/api/calendars", { headers: headers() });
  assert.equal((await calendars.json())[0].id, "primary");
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);
  const next = new Date(tomorrow.getTime() + 86400000);
  const range = new URLSearchParams({
    timeMin: tomorrow.toISOString(),
    timeMax: next.toISOString(),
    calendarId: "primary",
  });
  const events = await app.request(`/api/calendar/events?${range}`, { headers: headers() });
  assert.equal(events.status, 200);
  assert.deepEqual(await events.json(), []);
  const thread = await app.request("/api/mail/threads/trip-thread", { headers: headers() });
  assert.equal(thread.status, 200);
  assert.equal((await thread.json())[0].id, "mail-fieldtrip");
  const invalid = await app.request(
    "/api/calendar/events?timeMin=2026-09-20T00:00:00Z&timeMax=2026-09-19T00:00:00Z",
    { headers: headers() },
  );
  assert.equal(invalid.status, 422);
});
function sampleRun(threadId: string, runId: string, messageId: string, content: string) {
  return new ConversationAgent(config, agent, "local-user").run({
    threadId,
    runId,
    messages: [{ id: messageId, role: "user", content }],
    tools: [],
    context: [],
    state: {},
  });
}

test("sample agent streams actual AG-UI events without a model key", async () => {
  const info = await app.request("/api/copilotkit/info", { headers: headers() });
  assert.equal(info.status, 200);
  const stream = JSON.stringify(
    await lastValueFrom(
      sampleRun("sample-test", "sample-run", "message1", "Show my calendar").pipe(toArray()),
    ),
  );
  assert.match(stream, /RUN_STARTED/);
  assert.match(stream, /TEXT_MESSAGE_CONTENT/);
  assert.match(stream, /RUN_FINISHED/);
  assert.match(stream, /Your local calendar has/);
});

test("guided document delegation streams a rich tool result bound to its saved task", async () => {
  const events = await lastValueFrom(
    sampleRun(
      "document-thread",
      "document-run",
      "document-request",
      "Complete the permission slip",
    ).pipe(toArray()),
  );
  const start = events.find((event) => event.type === EventType.TOOL_CALL_START);
  const result = events.find((event) => event.type === EventType.TOOL_CALL_RESULT);
  assert.equal(start?.toolCallName, "delegate_task");
  assert.equal(result?.toolCallId, start?.toolCallId);
  assert.ok(result && typeof result.content === "string");
  const { id } = JSON.parse(result.content);
  const task = await db.get<{ input: { messageId: string }; kind: string }>(
    "local-user",
    "tasks",
    id,
  );
  assert.equal(task?.kind, "document");
  assert.equal(task?.input.messageId, "mail-fieldtrip");
});

test("awareness cloud connector status and connection validation use the workspace session", async () => {
  assert.equal((await app.request("/api/awareness")).status, 401);
  const statusResponse = await app.request("/api/awareness", { headers: headers() });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.configured, false);
  assert.equal(status.state, "disconnected");

  const workspace: Workspace = await (
    await app.request("/api/workspace", { headers: headers() })
  ).json();
  assert.equal(
    workspace.connections.find((connection) => connection.id === "awareness")?.status,
    "unconfigured",
  );

  const invalid = await app.request("/api/awareness/connect", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ connect_token: "short" }),
  });
  assert.equal(invalid.status, 422);
});
