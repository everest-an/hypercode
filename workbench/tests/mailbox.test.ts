import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Auth } from "../apps/server/src/auth.ts";
import type { Config } from "../apps/server/src/config.ts";
import { createStore, type Store } from "../apps/server/src/db.ts";
import { Files } from "../apps/server/src/files.ts";
import { GoogleAuth } from "../apps/server/src/google-auth.ts";
import { MailboxService } from "../apps/server/src/mailbox.ts";
import { WorkspaceService } from "../apps/server/src/workspace.ts";

let db: Store;
let root: string;
let config: Config;
let files: Files;
let mailbox: MailboxService;
const owner = "u-abcdef123456";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "hypercode-mailbox-"));
  db = await createStore();
  config = {
    mode: "live",
    port: 8787,
    host: "127.0.0.1",
    publicUrl: "http://localhost:8787",
    dataDir: root,
    agentBackend: "model",
    allowedOrigins: [],
    googleRedirectUri: "http://localhost:8787/api/google/callback",
    encryptionKey: randomBytes(32).toString("base64"),
    platformMailDomain: "agent.awareliquid.ai",
    platformMailFrom: "agent@agent.awareliquid.ai",
    platformMailFromName: "HyperCode Mail",
    platformSmtp: {
      host: "smtp.example.com",
      port: 465,
      secure: true,
      username: "agent@agent.awareliquid.ai",
      password: "test-password",
    },
    mailInboundSecret: "inbound-test-secret",
    emailitWebhookSecret: "whsec_test_secret",
  };
  const auth = new Auth(db, config, "test-signing-key");
  files = new Files(db, config, auth);
  mailbox = new MailboxService(db, config, files);
});

after(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

test("a platform mailbox gets a stable address and inbound alias", async () => {
  const first = await mailbox.ensure(owner);
  const second = await mailbox.ensure(owner);
  assert.equal(first.address, `${owner}@agent.awareliquid.ai`);
  assert.equal(first.address, second.address);
  assert.equal(first.sendMode, "platform");
  assert.equal(await mailbox.view(owner).then((value) => value.platformConfigured), true);
});

test("SMTP passwords are encrypted at rest and never returned", async () => {
  await mailbox.update(owner, {
    displayName: "Ada's mailbox",
    sendMode: "smtp",
    smtp: {
      host: "smtp.example.com",
      port: 587,
      secure: false,
      username: "ada@example.com",
      password: "super-secret",
    },
  });
  const stored = await db.get<{ smtp?: { secret?: string } }>(owner, "mailboxes", "primary");
  assert.ok(stored?.smtp?.secret);
  assert.equal(stored?.smtp?.secret?.includes("super-secret"), false);
  const view = await mailbox.view(owner);
  assert.equal(view.sendMode, "smtp");
  assert.equal(view.smtp?.configured, true);
  assert.equal(JSON.stringify(view).includes("super-secret"), false);
});

test("inbound mail resolves the alias, imports attachments and threads replies", async () => {
  await mailbox.update(owner, {
    sendMode: "platform",
    smtp: null,
  });
  const address = (await mailbox.ensure(owner)).address;
  const first = await mailbox.receive(
    JSON.stringify({
      to: address,
      from: "Alice <alice@example.com>",
      subject: "Hello",
      text: "First message",
      messageId: "<first@example.com>",
      attachments: [
        {
          filename: "note.txt",
          contentType: "text/plain",
          content: Buffer.from("attached").toString("base64"),
        },
      ],
    }),
    "application/json",
  );
  assert.equal(first.attachments, 1);
  const inbox = await db.list<{
    id: string;
    threadId: string;
    body: string;
    attachments: string[];
    messageId?: string;
  }>(owner, "mail");
  const saved = inbox.find((message) => message.id === first.id);
  assert.ok(saved);
  assert.equal(saved?.body, "First message");
  assert.equal(saved?.attachments.length, 1);
  const file = await files.get(owner, saved?.attachments[0] ?? "");
  assert.equal(file.name, "note.txt");

  const second = await mailbox.receive(
    JSON.stringify({
      to: address,
      from: "Alice <alice@example.com>",
      subject: "Re: Hello",
      text: "Second message",
      messageId: "<second@example.com>",
      inReplyTo: "<first@example.com>",
    }),
    "application/json",
  );
  const all = await db.list<{ id: string; threadId: string }>(owner, "mail");
  assert.equal(
    all.find((message) => message.id === second.id)?.threadId,
    all.find((message) => message.id === first.id)?.threadId,
  );
});

test("the workspace shows local mail without a Google grant", async () => {
  const auth = new Auth(db, config, "test-signing-key");
  const workspace = new WorkspaceService(
    db,
    config,
    files,
    new GoogleAuth(db, config),
    mailbox,
  );
  const snapshot = await workspace.snapshot(owner);
  assert.equal(snapshot.profile.email, `${owner}@agent.awareliquid.ai`);
  assert.ok(snapshot.mail.some((message) => message.subject === "Hello"));
  assert.equal(
    snapshot.connections.find((connection) => connection.id === "mail")?.status,
    "connected",
  );
});

test("inbound mail requires the configured secret", async () => {
  assert.equal(mailbox.verifyInboundSecret(undefined), false);
  assert.equal(mailbox.verifyInboundSecret("wrong"), false);
  assert.equal(mailbox.verifyInboundSecret("inbound-test-secret"), true);
});

test("Emailit polling imports attachments from the inbox API", async () => {
  const pollOwner = "u-pollen123456";
  const settings = await mailbox.ensure(pollOwner);
  config.emailitApiKey = "test-emailit-key";
  config.emailitPollEnabled = true;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/v2/emails?type=inbound"))
      return Response.json({ data: [{ id: "em_poll_1" }] });
    if (url.includes("/v2/emails/em_poll_1"))
      return Response.json({
        object: "email",
        id: "em_poll_1",
        type: "inbound",
        status: "received",
        to: settings.address,
        from: "sender@example.com",
        subject: "Polled attachment",
        message_id: "<poll-1@example.com>",
        created_at: new Date().toISOString(),
        body: { text: "Attached.", html: null },
        attachments: [
          {
            filename: "poll.txt",
            content_type: "text/plain",
            content: Buffer.from("polled bytes").toString("base64"),
          },
        ],
      });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    assert.equal((await mailbox.pollInbound()).processed, 1);
  } finally {
    globalThis.fetch = originalFetch;
    config.emailitApiKey = undefined;
    config.emailitPollEnabled = false;
  }
  const saved = (await db.list<{ subject: string; attachments: string[] }>(pollOwner, "mail")).find(
    (mail) => mail.subject === "Polled attachment",
  );
  assert.equal(saved?.attachments.length, 1);
  assert.equal(
    (await files.bytes(pollOwner, saved?.attachments[0] ?? "")).toString(),
    "polled bytes",
  );
});

test("Emailit signatures cover the timestamp and raw body", () => {
  const raw = JSON.stringify([{ type: "email.received", data: { subject: "Hi" } }]);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", "whsec_test_secret")
    .update(`${timestamp}.${raw}`)
    .digest("hex");
  assert.equal(mailbox.verifyEmailitSignature(raw, signature, timestamp), true);
  assert.equal(mailbox.verifyEmailitSignature(`${raw} `, signature, timestamp), false);
  assert.equal(
    mailbox.verifyEmailitSignature(raw, signature, String(Number(timestamp) - 400)),
    false,
  );
});
