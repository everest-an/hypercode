import { randomUUID, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Environment, SignedDataVerifier } from "@apple/app-store-server-library";
import { MessageSchema } from "@ag-ui/core";
import { serveStatic } from "@hono/node-server/serve-static";
import { CopilotKitIntelligence } from "@copilotkit/runtime/v2";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { emailDraftSchema, proposalSchema, type Artifact, type Site } from "../../../packages/domain/src/index.ts";
import { createBundleStream, gunzipBody, parseBundle } from "./bundle.ts";
import { storageLimitFor } from "./config.ts";
import { ActionService } from "./actions.ts";
import { agentConfigured, makeRuntime } from "./agent.ts";
import { createAuth } from "./auth.ts";
import { AwarenessRuntime } from "./awareness.ts";
import { BrowserService } from "./browser.ts";
import { registerPushToken } from "./push.ts";
import { ComputerService, type DockerRunner } from "./computer.ts";
import { computerRoutes } from "./computer-routes.ts";
import { ConversationStore } from "./conversations.ts";
import { assertApiDeploymentConfig, type Config } from "./config.ts";
import type { Store } from "./db.ts";
import { llmProxyRoutes } from "./engine/llm-proxy.ts";
import { agentRoutes } from "./engine/routes.ts";
import { AgentService } from "./engine/service.ts";
import { AppError } from "./errors.ts";
import { Files, isHtmlArtifact, mimeForName } from "./files.ts";
import { extractOfficeText, officePreviewKind } from "./office.ts";
import { Sites, type SiteDnsResolver } from "./sites.ts";
import { Shares } from "./shares.ts";
import { GithubService } from "./github.ts";
import { GoogleAuth } from "./google-auth.ts";
import { MailboxService } from "./mailbox.ts";
import { KnowledgeService } from "./knowledge.ts";
import { voiceRoutes } from "./voice.ts";
import { MdhubRuntime } from "./mdhub.ts";
import { Pairing } from "./pairing.ts";
import { sendPlatformMail } from "./system-mail.ts";
import { createRumLogger } from "./telemetry.ts";
import { WorkspaceService } from "./workspace.ts";
import { encryptSecret } from "../../../packages/integrations/src/vault.ts";

const APPLE_BUNDLE_ID = process.env.APPLE_BUNDLE_ID || "ai.awareliquid.hypercode";
const APPLE_APP_ID = Number(process.env.APPLE_APP_ID || "6826464018");
const IAP_PRODUCT_IDS = new Set(
  (process.env.IAP_PRODUCT_IDS || "ai.awareliquid.hypercode.pro.monthly")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);

let appleRoots: Buffer[] | undefined;
/**
 * Read Apple's DER roots once and fail loudly if a deploy ever ships an HTML
 * error page (which happened once and turned every purchase into a generic
 * verification failure).
 */
function loadAppleRoots(): Buffer[] {
  if (appleRoots) return appleRoots;
  const roots = [
    readFileSync(new URL("./certs/AppleRootCA-G3.cer", import.meta.url)),
    readFileSync(new URL("./certs/AppleRootCA-G2.cer", import.meta.url)),
  ];
  for (const root of roots) new X509Certificate(root);
  appleRoots = roots;
  return roots;
}

/**
 * Verify a StoreKit 2 signed transaction against Apple's root certificates.
 * The unverified payload is only used to choose the matching Apple
 * environment; the returned transaction comes from the verified signature.
 */
async function verifyAppStoreTransaction(jws: string) {
  const payload = JSON.parse(
    Buffer.from(jws.split(".")[1] || "", "base64url").toString("utf8"),
  ) as { environment?: string };
  const environment =
    payload.environment === "Production"
      ? Environment.PRODUCTION
      : payload.environment === "Xcode"
        ? Environment.XCODE
        : payload.environment === "LocalTesting"
          ? Environment.LOCAL_TESTING
          : Environment.SANDBOX;
  const roots = loadAppleRoots();
  const verifier = new SignedDataVerifier(
    roots,
    false,
    environment,
    APPLE_BUNDLE_ID,
    environment === Environment.PRODUCTION ? APPLE_APP_ID : undefined,
  );
  return verifier.verifyAndDecodeTransaction(jws);
}

type ToolAwareMessage = {
  role?: string;
  toolCalls?: { id?: string }[];
  toolCallId?: string;
};

/**
 * A run can stop after the model emitted a tool call but before the tool
 * result was stored. Replaying that history makes the provider reject the
 * whole thread. Drop the incomplete assistant turn and any orphan tool
 * results before CopilotKit sees them.
 */
function repairToolHistory<T extends ToolAwareMessage>(messages: readonly T[]): T[] {
  const validToolIds = new Set<string>();
  const dropped = new Set<number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    const callIds = new Set(
      message.toolCalls.map((call) => call.id).filter((id): id is string => Boolean(id)),
    );
    const resultIds = new Set<string>();
    let cursor = index + 1;
    while (cursor < messages.length && messages[cursor].role === "tool") {
      const id = messages[cursor].toolCallId;
      if (typeof id === "string") resultIds.add(id);
      cursor += 1;
    }
    if ([...callIds].every((id) => resultIds.has(id))) {
      for (const id of callIds) validToolIds.add(id);
      continue;
    }
    dropped.add(index);
    for (let tool = index + 1; tool < cursor; tool += 1) dropped.add(tool);
  }
  return messages.filter((message, index) => {
    if (dropped.has(index)) return false;
    if (message.role === "tool")
      return typeof message.toolCallId === "string" && validToolIds.has(message.toolCallId);
    return true;
  });
}

/**
 * The consent round trip happens in a window the app opened, so the result has to reach the app
 * window that still holds the live session — a fresh page load would lose it, which is why the
 * old "go back and refresh yourself" page was the only thing that could be said here.
 *
 * `returnOrigin` is only ever set from an origin the deployment allowlisted at connect time, so
 * it is a configured value rather than caller text; without one there is no verified window to
 * hand the result to, and the page keeps the manual instruction instead of guessing.
 */
export function callbackPage(heading: string, returnOrigin?: string, connected = true) {
  const handback = returnOrigin
    ? `<script>try{window.opener?.postMessage({type:"hypercode:google-connected",ok:${connected}},${JSON.stringify(
        returnOrigin,
      ).replace(/<\//g, "<\\/")});}catch(e){}window.close();</script>`
    : "";
  const hint = returnOrigin
    ? "You can return to HyperCode."
    : "Return to HyperCode and refresh your workspace.";
  return `<h1>${heading}</h1>${handback}<p>${hint}</p>`;
}

export async function createApp(
  db: Store,
  config: Config,
  options: {
    docker?: DockerRunner;
    githubFetch?: typeof fetch;
    siteDns?: SiteDnsResolver;
  } = {},
) {
  assertApiDeploymentConfig(config);
  try {
    loadAppleRoots();
  } catch (error) {
    console.error(
      "Apple root certificates are invalid; App Store purchase verification will fail",
      error,
    );
  }
  const auth = await createAuth(db, config),
    files = new Files(db, config, auth),
    sites = new Sites(db, config, Date.now, { dns: options.siteDns }),
    shares = new Shares(db, config, files),
    google = new GoogleAuth(db, config),
    mailbox = new MailboxService(db, config, files),
    workspace = new WorkspaceService(db, config, files, google, mailbox);
  const actions = new ActionService(db, {
    execute: (owner, input, connectionId, targetVersion) =>
      workspace.execute(owner, input, connectionId, targetVersion),
    prepare: (owner, input, connectionId) => workspace.prepare(owner, input, connectionId),
    connected: (owner) => workspace.connected(owner),
    connection: (owner) => workspace.connection(owner),
    emailReady: (owner) => workspace.emailReady(owner),
    emailAccount: (owner) => workspace.emailAccount(owner),
    emailMode: (owner) => workspace.emailMode(owner),
  });
  const browser = new BrowserService(db, config, auth, files);
  const computer = new ComputerService(db, config, options.docker);
  const github = new GithubService(db, config, { fetchImpl: options.githubFetch });
  const agent = new AgentService(db, config, workspace, files, actions, browser, computer);
  agent.sites = sites;
  agent.github = github;
  const awarenessOwner = config.awareness?.owner ?? auth.ownerForAccessKey(config.accessKey);
  if (config.awareness && !awarenessOwner) {
    console.warn(
      "[Awareness] env connector disabled: set AWARENESS_HYPERCODE_OWNER for shared-account deployments",
    );
  }
  const awareness = new AwarenessRuntime(agent, {
    dataDir: config.dataDir,
    env: config.awareness,
    apiBase: config.awareness?.apiBase,
    deviceId:
      config.awareness?.deviceId ??
      `hypercode-${config.computerDeploymentId?.trim() || "cloud"}`,
    deviceName: config.awareness?.deviceName ?? "HyperCode Cloud",
    pollIntervalSec: config.awareness?.pollIntervalSec,
    heartbeatIntervalSec: config.awareness?.heartbeatIntervalSec,
    triggerTimeoutSec: config.awareness?.triggerTimeoutSec,
    defaultOwner: awarenessOwner,
    sharedAccounts: config.sharedAccounts,
  });
  const mdhubOwner = config.mdhub?.owner ?? auth.ownerForAccessKey(config.accessKey);
  if (config.mdhub && !mdhubOwner) {
    console.warn(
      "[MDHUB] env connector disabled: set MDHUB_HYPERCODE_OWNER for shared-account deployments",
    );
  }
  const mdhub = new MdhubRuntime(agent, {
    dataDir: config.dataDir,
    env: config.mdhub,
    apiBase: config.mdhub?.apiBase,
    pollIntervalSec: config.mdhub?.pollIntervalSec,
    maxConcurrent: config.mdhub?.maxConcurrent,
    defaultOwner: mdhubOwner,
    sharedAccounts: config.sharedAccounts,
  });
  const intelligence =
    config.threadsMode === "local"
      ? undefined
      : new CopilotKitIntelligence({ apiKey: config.intelligenceApiKey });
  const runtime = makeRuntime(config, agent, auth, intelligence);
  const pairing = new Pairing(config);
  const knowledge = new KnowledgeService(db, files, config);
  const app = new Hono<{ Variables: { owner: string } }>();
  const conversations = new ConversationStore(db);
  const decorateSite = (owner: string, site: Site): Site => ({
    ...site,
    downloadUrl: auth.sign(owner, `/api/sites/${site.id}/download`, 24 * 60 * 60 * 1000),
    versions: site.versions.map((version) => ({
      ...version,
      downloadUrl: auth.sign(
        owner,
        `/api/sites/${site.id}/versions/${version.id}/download`,
        24 * 60 * 60 * 1000,
      ),
    })),
  });
  const decorateSites = (owner: string, list: Site[]) =>
    list.map((site) => decorateSite(owner, site));
  const recordRum = createRumLogger();
  const origins = new Set([...config.allowedOrigins, new URL(config.publicUrl).origin]);
  const frameAncestors = [
    "'self'",
    ...new Set(
      [...origins]
        .map((origin) => {
          try {
            return new URL(origin).origin;
          } catch {
            return undefined;
          }
        })
        .filter((origin): origin is string => Boolean(origin)),
    ),
  ].join(" ");
  const siteCsp =
    "sandbox allow-scripts allow-forms allow-popups allow-modals; default-src 'none'; img-src data: blob: https:; media-src data: blob: https:; style-src 'unsafe-inline' https:; script-src 'unsafe-inline' https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://unpkg.com; font-src data: https:; connect-src 'none'; frame-ancestors " +
    frameAncestors;
  app.use("*", async (c, next) => {
    const started = performance.now();
    const origin = c.req.header("origin");
    if (origin && !origins.has(origin)) return c.json({ error: "Origin is not allowed" }, 403);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    await next();
    const path = c.req.path;
    if (
      (path.startsWith("/api/") || path.startsWith("/internal/llm/")) &&
      path !== "/api/rum" &&
      !path.includes("/copilotkit/") &&
      !/\/(?:events|stream)$/.test(path)
    ) {
      const ms = Math.round(performance.now() - started);
      const threshold = Math.max(1, Number(process.env.SLOW_REQUEST_LOG_MS ?? 400) || 400);
      if (ms >= threshold || c.res.status >= 500) {
        console.log(`[http] method=${c.req.method} path=${path} status=${c.res.status} ms=${ms}`);
      }
    }
  });
  app.use(
    "*",
    cors({
      origin: (origin) => (origins.has(origin) ? origin : undefined),
      allowHeaders: ["Content-Type", "Authorization"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      credentials: true,
    }),
  );
  const defaultBodyLimit = bodyLimit({
    maxSize: 128 * 1024 * 1024,
    onError: (c) => c.json({ error: "Request is too large; files must be 100 MB or smaller" }, 413),
  });
  app.use("*", async (c, next) => {
    // The import route streams its own gzip tar and enforces per-file and account quotas while reading.
    if (c.req.path === "/api/account/import/bundle") return next();
    return defaultBodyLimit(c, next);
  });
  app.onError((error, c) => {
    if (error instanceof z.ZodError)
      return c.json({ error: error.issues.map((i) => i.message).join("; ") }, 422);
    if (error instanceof AppError) return c.json({ error: error.message }, error.status);
    if (error.name === "PdfError" || error.name === "RecurringEventError")
      return c.json({ error: error.message }, 422);
    if (error instanceof SyntaxError) return c.json({ error: "Invalid request data" }, 400);
    // Provider and document errors are useful, but raw stack traces and token-bearing responses are not.
    console.error(`[HyperCode] ${error.name}`);
    return c.json(
      {
        error:
          error.name === "PdfError" || error.name === "GoogleApiError"
            ? error.message
            : "Request failed. Check the server setup and try again.",
      },
      502,
    );
  });
  // Control-plane account upsert for the shared runtime. The provisioning API
  // is the only caller; it holds PROVISION_ADMIN_TOKEN.
  app.post("/api/admin/accounts", async (c) => {
    const expected = process.env.PROVISION_ADMIN_TOKEN || "";
    if (!expected || c.req.header("x-provision-secret") !== expected) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const body = z
      .object({
        email: z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
        owner: z.string().min(3).max(64),
        accessKeyHash: z.string().regex(/^[a-f0-9]{64}$/),
        plan: z.enum(["free", "paid"]).optional(),
        months: z.number().int().min(1).max(24).optional(),
        expiresAt: z.iso.datetime({ offset: true }).optional(),
      })
      .parse(await c.req.json());
    const plan = body.plan ?? "free";
    const months = body.months ?? 1;
    const expiresAt =
      plan === "paid"
        ? body.expiresAt
          ? new Date(body.expiresAt)
          : new Date(Date.now() + months * 30 * 24 * 3600 * 1000)
        : null;
    await db.upsertAccount({
      email: body.email.toLowerCase(),
      owner: body.owner,
      accessKeyHash: body.accessKeyHash,
      plan,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
    });
    await db.setQuota(
      body.owner,
      plan,
      plan === "paid"
        ? Number(process.env.PAID_MONTHLY_REQUESTS ?? 5000)
        : Number(process.env.FREE_MONTHLY_REQUESTS ?? 200),
      plan === "paid"
        ? Number(process.env.PAID_MONTHLY_TOKENS ?? 20_000_000)
        : Number(process.env.FREE_MONTHLY_TOKENS ?? 500000),
      expiresAt,
    );
    await mailbox.ensure(body.owner);
    await db.recordBillingEvent(body.owner, `admin.account.${plan}`, body);
    return c.json({ ok: true, plan, expiresAt });
  });

  const provisionAuthorized = (c: Context) => {
    const expected = process.env.PROVISION_ADMIN_TOKEN || "";
    return Boolean(expected) && c.req.header("x-provision-secret") === expected;
  };

  // Erase an owner's workspace data for in-app account deletion.
  app.post("/api/admin/accounts/delete", async (c) => {
    if (!provisionAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
    const body = z
      .object({ owner: z.string().min(3).max(64) })
      .parse(await c.req.json());
    await browser.purgeOwner(body.owner);
    await sites.removeOwner(body.owner);
    await github.removeOwner(body.owner);
    await awareness.disconnect(body.owner).catch(() => undefined);
    await mdhub.disconnect(body.owner).catch(() => undefined);
    await computer.removeOwner(body.owner).catch(() => undefined);
    await files.removeOwner(body.owner);
    await db.deleteOwner(body.owner);
    return c.json({ ok: true });
  });

  // Link or refresh the Trust3 API key used to route this owner's model calls
  // through their own Trust3 subscription (trial/paid). Keys are encrypted at
  // rest with TOKEN_ENCRYPTION_KEY and never returned by any API.
  app.post("/api/admin/accounts/trust3", async (c) => {
    if (!provisionAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
    if (!config.encryptionKey) {
      return c.json({ error: "credential encryption is not configured" }, 503);
    }
    const body = z
      .object({
        email: z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
        owner: z.string().min(3).max(64),
        trust3ApiKey: z.string().min(8).max(512).nullable().optional(),
        trust3Keys: z
          .array(
            z.object({
              apiKey: z.string().min(8).max(512),
              groupId: z.number().int().min(0).max(100000).nullable().optional(),
              platform: z.string().trim().max(64).optional(),
              expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
            }),
          )
          .max(20)
          .optional(),
        trust3GroupId: z.number().int().min(0).max(100000).nullable().optional(),
        trust3ExpiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
      })
      .parse(await c.req.json());
    const suppliedKeys = (body.trust3Keys ?? []).filter((key) => key.apiKey.trim());
    const keysCipher = suppliedKeys.length
      ? encryptSecret(JSON.stringify(suppliedKeys), config.encryptionKey)
      : null;
    const primaryApiKey =
      body.trust3ApiKey !== undefined
        ? body.trust3ApiKey
        : suppliedKeys[0]?.apiKey ?? null;
    const keyCipher = primaryApiKey
      ? encryptSecret(primaryApiKey, config.encryptionKey)
      : null;
    const expiresAt = body.trust3ExpiresAt
      ? new Date(body.trust3ExpiresAt).toISOString()
      : null;
    const email = body.email.toLowerCase();
    const route = {
      keyCipher,
      keysCipher,
      groupId: body.trust3GroupId ?? null,
      expiresAt,
    };
    let updated = await db.setAccountTrust3(email, body.owner, route);
    if (!updated && !config.sharedAccounts) {
      await db.ensureAccountForTrust3(email, body.owner);
      updated = await db.setAccountTrust3(email, body.owner, route);
    }
    if (!updated) return c.json({ error: "account not found" }, 404);
    console.log(
      `[trust3] route ${keyCipher ? "linked" : "cleared"} owner=${body.owner} keys=${suppliedKeys.length} group=${body.trust3GroupId ?? "-"} expires=${expiresAt ?? "-"}`,
    );
    return c.json({ ok: true, linked: Boolean(keyCipher || keysCipher), expiresAt });
  });

  // Rotate the long-lived workspace key and revoke sessions after a password reset.
  app.post("/api/admin/accounts/rotate-key", async (c) => {
    if (!provisionAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
    const body = z
      .object({
        email: z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
        owner: z.string().min(3).max(64),
        accessKeyHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(await c.req.json());
    const updated = await db.rotateAccessKey(
      body.email.toLowerCase(),
      body.owner,
      body.accessKeyHash,
    );
    if (!updated) return c.json({ error: "account not found" }, 404);
    await db.deleteSessionsForOwner(body.owner);
    return c.json({ ok: true });
  });

  // Transactional account mail (verification and password reset), sent with the
  // platform SMTP identity. Only the provisioning API holds the shared secret.
  app.post("/api/admin/mail/send", async (c) => {
    if (!provisionAuthorized(c)) return c.json({ error: "unauthorized" }, 401);
    const body = z
      .object({
        to: z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
        subject: z.string().min(1).max(200),
        text: z.string().min(1).max(20_000),
        html: z.string().max(50_000).optional(),
      })
      .parse(await c.req.json());
    try {
      const messageId = await sendPlatformMail(config, body);
      return c.json({ ok: true, messageId });
    } catch (error) {
      console.error("admin mail send failed", error);
      return c.json({ error: "mail delivery failed" }, 502);
    }
  });

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      mode: config.mode,
      agentConfigured: agentConfigured(config),
      browserConfigured: Boolean(config.workerUrl && config.workerToken),
    }),
  );
  // ---- 账户与用量（与计量同源：model_calls + quotas）----
  const quotaOwner = () => (process.env.LLM_DEFAULT_OWNER || "tenant").trim();
  app.get("/api/account", async (c) => {
    const owner = config.sharedAccounts
      ? await auth.owner(c.req.header("authorization"))
      : quotaOwner();
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const [status, voiceStatus] = await Promise.all([
      db.quotaStatus(owner, periodStart),
      db.voiceQuotaStatus(owner, periodStart),
    ]);
    const storageOwner = config.sharedAccounts
      ? owner
      : await auth.owner(c.req.header("authorization")).then((sessionOwner) => sessionOwner).catch(() => owner);
    const storageUsed = await db.storageBytes(storageOwner);
    const storageLimit = storageLimitFor(status.plan, config);
    return c.json({
      owner,
      plan: status.plan,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      used: { requests: status.usedRequests, tokens: status.usedTokens },
      limits: { requests: status.limitRequests, tokens: status.limitTokens },
      remaining: {
        requests: Math.max(0, status.limitRequests - status.usedRequests),
        tokens: Math.max(0, status.limitTokens - status.usedTokens),
      },
      storage: {
        usedBytes: storageUsed,
        limitBytes: storageLimit,
        exceeded: storageUsed >= storageLimit,
      },
      voice: {
        usedSeconds: voiceStatus.usedSeconds,
        limitSeconds: voiceStatus.limitSeconds,
        remainingSeconds: Math.max(0, voiceStatus.limitSeconds - voiceStatus.usedSeconds),
        usedRequests: voiceStatus.usedRequests,
        exceeded: voiceStatus.exceeded,
      },
      exceeded: status.exceeded,
      upgradeUrl: process.env.UPGRADE_URL || "",
      // Stripe's customer portal (or a hosted billing page) is where a web
      // subscriber cancels or changes payment. iOS subscribers must use the
      // App Store instead, so the client only shows this off iOS.
      billingPortalUrl: process.env.BILLING_PORTAL_URL || "",
    });
  });

  app.get("/api/account/export", async (c) => {
    // Unlike plan/usage, this returns user content. Always require the session
    // token, including single-tenant installations.
    const owner = await auth.owner(c.req.header("authorization"));
    const data = await db.exportOwner(owner);
    c.header(
      "content-disposition",
      `attachment; filename="hypercode-export-${Date.now()}.json"`,
    );
    return c.json(data);
  });

  app.get("/api/account/export/bundle", async (c) => {
    const owner = await auth.owner(c.req.header("authorization"));
    const manifest = await db.exportOwner(owner);
    const artifacts = await db.list<Artifact>(owner, "files");
    c.header("Content-Type", "application/gzip");
    c.header(
      "Content-Disposition",
      `attachment; filename="hypercode-files-${Date.now()}.tar.gz"`,
    );
    const stream = createBundleStream({
      manifest,
      files: artifacts.map((artifact) => ({
        id: artifact.id,
        read: () => files.bytes(owner, artifact.id),
      })),
    });
    return c.body(stream as never);
  });

  app.post("/api/account/import/bundle", async (c) => {
    const owner = await auth.owner(c.req.header("authorization"));
    const raw = c.req.raw.body;
    if (!raw) throw new AppError("Choose a HyperCode export bundle", 400);
    let manifestSeen = false;
    let manifestFiles: Map<string, Record<string, unknown>> | null = null;
    let imported = 0;
    let importedBytes = 0;
    try {
      for await (const entry of parseBundle(gunzipBody(raw as ReadableStream<Uint8Array>))) {
        if (entry.name === "export.json") {
          const manifest = JSON.parse(new TextDecoder().decode(entry.bytes)) as {
            format?: string;
            records?: { files?: Array<Record<string, unknown>> };
          };
          if (manifest.format !== "hypercode-export/v1") {
            throw new AppError("Unsupported export bundle", 422);
          }
          manifestFiles = new Map(
            (manifest.records?.files ?? [])
              .filter((file) => typeof file.id === "string")
              .map((file) => [String(file.id), file]),
          );
          const declared = [...manifestFiles.values()].reduce(
            (sum, file) => sum + Math.max(0, Number(file.size ?? 0)),
            0,
          );
          await files.assertStorage(owner, declared);
          manifestSeen = true;
          continue;
        }
        if (!manifestSeen || !manifestFiles) {
          throw new AppError("Bundle manifest must come before files", 422);
        }
        const id = entry.name.slice("files/".length);
        const meta = manifestFiles.get(id);
        if (!meta) throw new AppError("Bundle file is missing from the manifest", 422);
        await files.importUpload(
          owner,
          typeof meta.name === "string" && meta.name ? meta.name : "file",
          typeof meta.mimeType === "string" ? meta.mimeType : "application/octet-stream",
          entry.bytes,
          "Imported bundle",
        );
        imported += 1;
        importedBytes += entry.bytes.length;
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("Invalid HyperCode export bundle", 422);
    }
    if (!manifestSeen) throw new AppError("Bundle is missing export.json", 422);
    return c.json({ format: "hypercode-export/v1", files: imported, bytes: importedBytes });
  });

  // ---- 计费回调（trust3 -> HyperCode）：只接受带密钥的服务端调用 ----
  const PAID_REQUESTS = () => Number(process.env.PAID_MONTHLY_REQUESTS ?? 5000);
  const PAID_TOKENS = () => Number(process.env.PAID_MONTHLY_TOKENS ?? 20_000_000);

  app.post("/api/billing/webhook", async (c) => {
    const secret = process.env.BILLING_WEBHOOK_SECRET ?? "";
    const provided = c.req.header("x-billing-secret") ?? "";
    if (!secret || provided !== secret) {
      return c.json({ ok: false, error: "unauthorized" }, 401);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      owner?: string;
      plan?: string;
      months?: number;
      event?: string;
    };
    const owner = (body.owner || quotaOwner()).trim();
    const plan = body.plan === "free" ? "free" : "paid";
    const months = Math.max(1, Number(body.months ?? 1));
    const expiresAt =
      plan === "paid" ? new Date(Date.now() + months * 30 * 24 * 3600 * 1000) : null;
    await db.setQuota(
      owner,
      plan,
      plan === "paid" ? PAID_REQUESTS() : Number(process.env.FREE_MONTHLY_REQUESTS ?? 200),
      plan === "paid" ? PAID_TOKENS() : Number(process.env.FREE_MONTHLY_TOKENS ?? 500000),
      expiresAt,
    );
    await db.recordBillingEvent(owner, String(body.event ?? "webhook"), body);
    return c.json({ ok: true, owner, plan, expiresAt });
  });

  // Per-IP sign-in throttle: 30 attempts per minute, scoped to the caller so
  // one noisy client cannot lock everybody else out. Pairing claims share it:
  // both turn a secret into a session.
  const loginBuckets = new Map<string, { window: number; count: number }>();
  const throttleSignIn = (c: Context) => {
    const ip =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      c.req.header("x-real-ip") ||
      "local";
    const now = Date.now();
    const bucket = loginBuckets.get(ip);
    if (!bucket || now - bucket.window > 60000) {
      loginBuckets.set(ip, { window: now, count: 1 });
    } else if (++bucket.count > 30) {
      throw new AppError("Too many sign-in attempts. Try again in a minute.", 429);
    }
    if (loginBuckets.size > 5000) {
      for (const [key, value] of loginBuckets) {
        if (now - value.window > 60000) loginBuckets.delete(key);
      }
    }
  };
  const openWorkspace = async (owner: string) => {
    await workspace.ensureSample(owner, actions);
    await agent.ensure(owner);
    if (config.mode === "sample") await agent.refreshIdeas(owner);
  };
  app.post("/api/session", async (c) => {
    throttleSignIn(c);
    const body = z.object({ accessKey: z.string().optional() }).parse(await c.req.json());
    const session = await auth.session(body.accessKey);
    await openWorkspace(session.owner);
    return c.json(session);
  });
  // A phone exchanges the short-lived code from the computer's QR for its own
  // session. The code is bound to the computer's owner, so both devices open
  // the same workspace instead of creating a second one.
  app.post("/api/pairing/claim", async (c) => {
    throttleSignIn(c);
    const body = z.object({ code: z.string().min(1).max(32) }).parse(await c.req.json());
    const owner = pairing.claim(body.code);
    const session = await auth.issue(owner, 30 * 24 * 60 * 60 * 1000);
    await openWorkspace(owner);
    return c.json(session);
  });
  app.get("/api/google/callback", async (c) => {
    if (c.req.query("error")) {
      const returnOrigin = await google.returnOrigin(c.req.query("state") ?? "");
      return c.html(callbackPage("Google connection cancelled", returnOrigin, false), 400);
    }
    const state = c.req.query("state"),
      code = c.req.query("code");
    if (!state || !code) throw new AppError("Google callback is incomplete");
    const { returnOrigin } = await google.callback(state, code);
    return c.html(callbackPage("Google is connected", returnOrigin));
  });
  // Inbound mail is authenticated by a shared secret, not a user session, so it
  // must be registered before the /api/* session gate below. The body is kept
  // as raw MIME when the provider posts it; JSON is accepted for simple relays.
  app.post("/api/mail/inbound", async (c) => {
    const raw = await c.req.text();
    const contentType = c.req.header("content-type") ?? "text/plain";
    if (mailbox.verifyInboundSecret(c.req.header("x-hypercode-mail-secret")))
      return c.json(await mailbox.receive(raw, contentType));
    if (
      !mailbox.verifyEmailitSignature(
        raw,
        c.req.header("x-emailit-signature"),
        c.req.header("x-emailit-timestamp"),
      )
    )
      return c.json({ error: "unauthorized" }, 401);
    const parsed = JSON.parse(raw);
    const events = Array.isArray(parsed) ? parsed : [parsed];
    const results: unknown[] = [];
    for (const event of events) {
      if (!event || typeof event !== "object" || event.type !== "email.received") continue;
      results.push(await mailbox.receive(JSON.stringify(event.data ?? event), "application/json"));
    }
    return c.json({ ok: true, processed: results.length, results });
  });
  // Client-side latency telemetry: small, anonymous, rate-limited events for RUM.
  app.post("/api/rum", async (c) => {
    const ip =
      (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim() ||
      c.req.header("x-real-ip") ||
      "unknown";
    const payload = await c.req.json().catch(() => null);
    if (payload) recordRum(ip, payload);
    return c.json({ ok: true });
  });
  const siteFileResponse = (
    c: Context,
    found: { file: { mimeType: string }; bytes: Uint8Array },
  ) => {
    const html = found.file.mimeType === "text/html";
    c.header("Content-Type", html ? "text/html; charset=utf-8" : found.file.mimeType);
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    if (html) c.header("Content-Security-Policy", siteCsp);
    return c.body(new Uint8Array(found.bytes));
  };
  // Public, unguessable-token preview for versioned site projects. HTML runs
  // in an opaque sandbox origin and cannot call the app API.
  app.get("/api/site-preview/:token/*", async (c) => {
    const token = c.req.param("token");
    const path = c.req.param("*") || "";
    const found = await sites.preview(token, path);
    if (!found) return c.text("Site preview not found", 404);
    return siteFileResponse(c, found);
  });
  // Public share links for Files. Tokens are unguessable and expire; active
  // content is never served inline.
  app.get("/api/share/:token", async (c) => {
    const resolved = await shares.resolve(c.req.param("token"));
    if (!resolved) return c.text("Share link not found", 404);
    if (resolved.expired) return c.text("Share link expired", 410);
    const { file, bytes } = resolved;
    const mime = file.mimeType || "application/octet-stream";
    const inline =
      mime === "application/pdf" || mime === "application/json" || mime.startsWith("image/") || mime.startsWith("text/");
    c.header("Content-Type", inline ? mime : "application/octet-stream");
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Disposition",
      `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    if (mime === "text/html") c.header("Content-Security-Policy", siteCsp);
    return c.body(new Uint8Array(bytes));
  });
  const platformHosts = new Set(
    [...origins].map((origin) => {
      try {
        return new URL(origin).hostname.toLowerCase();
      } catch {
        return "";
      }
    }),
  );
  platformHosts.add(new URL(config.publicUrl).hostname.toLowerCase());
  platformHosts.add("localhost");
  platformHosts.add("127.0.0.1");
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    if (
      c.req.path.startsWith("/api/") ||
      c.req.path.startsWith("/internal/") ||
      c.req.path.startsWith("/copilotkit")
    )
      return next();
    const forwarded = c.req.header("x-forwarded-host");
    const rawHost = (forwarded ?? c.req.header("host") ?? new URL(c.req.url).host)
      .split(",")[0]
      .trim()
      .toLowerCase();
    const host = rawHost.split(":")[0].replace(/\.$/, "");
    if (!host || platformHosts.has(host)) return next();
    const found = await sites.publicByHost(host, c.req.path);
    if (found === undefined) return next();
    if (found === null) return c.text("Site not found", 404);
    return siteFileResponse(c, found);
  });
  app.use("/api/*", async (c, next) => {
    const signedRoute =
      /^\/api\/files\/[^/]+\/(?:content|preview)$|^\/api\/browsers\/[^/]+\/(?:preview|console|stream|navigate)$|^\/api\/sites\/[^/]+\/(?:download|versions\/[^/]+\/download)$/.test(
        c.req.path,
      );
    const owner =
      signedRoute && c.req.query("signature")
        ? auth.verify(new URL(c.req.url))
        : await auth.owner(c.req.header("authorization"));
    c.set("owner", owner);
    await next();
  });
  app.post("/api/session/logout", async (c) => {
    await auth.revoke(c.req.header("authorization"));
    return c.json({ ok: true });
  });

  // StoreKit 2 entitlement sync. The app sends the signed transaction; we verify
  // Apple's signature locally, then apply the exact expiry to this owner.
  app.post("/api/billing/appstore", async (c) => {
    const owner = c.get("owner");
    const body = z
      .object({ signedTransactionInfo: z.string().min(20) })
      .parse(await c.req.json());
    let transaction: Awaited<ReturnType<typeof verifyAppStoreTransaction>>;
    try {
      transaction = await verifyAppStoreTransaction(body.signedTransactionInfo);
    } catch (error) {
      console.error("appstore verification failed", error);
      return c.json({ error: "Could not verify the App Store transaction." }, 400);
    }
    if (!transaction.productId || !IAP_PRODUCT_IDS.has(transaction.productId)) {
      return c.json({ error: "Unknown subscription product." }, 400);
    }
    if (transaction.bundleId !== APPLE_BUNDLE_ID) {
      return c.json({ error: "This transaction belongs to another app." }, 400);
    }
    if (transaction.revocationDate) {
      return c.json({ error: "This subscription was refunded or revoked." }, 403);
    }
    if (!transaction.expiresDate || transaction.expiresDate <= Date.now()) {
      return c.json({ error: "This subscription is not active." }, 400);
    }
    const expiresAt = new Date(transaction.expiresDate).toISOString();
    await db.setIapEntitlement(owner, {
      productId: transaction.productId,
      expiresAt,
      originalTransactionId:
        transaction.originalTransactionId ?? transaction.transactionId ?? "",
      environment: String(transaction.environment ?? "Unknown"),
      monthlyRequests: PAID_REQUESTS(),
      monthlyTokens: PAID_TOKENS(),
    });
    return c.json({
      ok: true,
      plan: "paid",
      expiresAt,
      productId: transaction.productId,
    });
  });
  // Only a computer that is already signed in may mint a code, and the code
  // only ever moves that same owner onto another device.
  app.post("/api/pairing", (c) => c.json(pairing.create(c.get("owner"))));
  app.get("/api/workspace", async (c) => {
    const [snapshot, reachable, ownerSites] = await Promise.all([
      workspace.snapshot(c.get("owner"), c.req.query("q")),
      browser.reachable(),
      sites.list(c.get("owner")),
    ]);
    snapshot.sites = decorateSites(c.get("owner"), ownerSites);
    snapshot.browsers = snapshot.browsers.map((s) => browser.decorate(c.get("owner"), s));
    // A configured worker that does not answer is offline, not ready.
    snapshot.connections = snapshot.connections.map((connection) =>
      connection.id === "browser" && connection.status === "connected" && !reachable
        ? { ...connection, status: "unavailable" }
        : connection,
    );
    const awarenessStatus = awareness.status(c.get("owner"));
    snapshot.connections.push({
      id: "awareness",
      name: "Awareness",
      status:
        awarenessStatus.state === "connected"
          ? "connected"
          : awarenessStatus.state === "error"
            ? "unavailable"
            : "unconfigured",
      account: awarenessStatus.memory_id,
      capabilities: ["Shared memory", "Remote triggers"],
    });
    const mdhubStatus = mdhub.status(c.get("owner"));
    snapshot.connections.push({
      id: "mdhub",
      name: "MDHUB",
      status:
        mdhubStatus.state === "connected"
          ? "connected"
          : mdhubStatus.state === "error"
            ? "unavailable"
            : "unconfigured",
      account: mdhubStatus.workspace?.name || mdhubStatus.agent?.handle,
      capabilities: ["Agent Mail", "Tasks & handoffs", "Documents"],
    });
    const githubStatus = await github.status(c.get("owner"));
    snapshot.connections.push({
      id: "github",
      name: "GitHub",
      status:
        githubStatus.state === "connected"
          ? "connected"
          : githubStatus.state === "error"
            ? "unavailable"
            : "unconfigured",
      account: githubStatus.login,
      capabilities: ["Code publishing", "Repositories"],
    });
    return c.json({ ...snapshot, computerEnabled: await computer.canUse(c.get("owner")) });
  });
  app.route(
    "/api/voice",
    voiceRoutes(db, {
      quotaOwner: (owner) => (config.sharedAccounts ? owner : quotaOwner()),
    }),
  );
  app.get("/api/knowledge/graph", async (c) =>
    c.json(
      await knowledge.graph(c.get("owner"), { refresh: c.req.query("refresh") === "1" }),
    ),
  );
  app.get("/api/knowledge/file", async (c) =>
    c.json(
      await knowledge.readFile(c.get("owner"), {
        project: c.req.query("project"),
        path: c.req.query("path"),
        fileId: c.req.query("fileId"),
      }),
    ),
  );
  app.get("/api/awareness", (c) => c.json(awareness.status(c.get("owner"))));
  app.post("/api/awareness/connect", async (c) => {
    const body = z
      .object({
        connect_token: z.string().trim().min(10).max(4096).optional(),
        api_key: z.string().trim().min(10).max(500).optional(),
        memory_id: z.string().trim().min(1).max(200).optional(),
      })
      .parse(await c.req.json());
    try {
      return c.json(await awareness.connect(body, c.get("owner")));
    } catch (error) {
      throw new AppError(
        error instanceof Error ? error.message : "Could not connect Awareness",
        400,
      );
    }
  });
  app.post("/api/awareness/disconnect", async (c) =>
    c.json(await awareness.disconnect(c.get("owner"))),
  );
  app.get("/api/mdhub", (c) => c.json(mdhub.status(c.get("owner"))));
  app.post("/api/mdhub/connect", async (c) => {
    const body = z
      .object({ token: z.string().trim().min(10).max(4096) })
      .parse(await c.req.json());
    try {
      return c.json(await mdhub.connect(body.token, c.get("owner")));
    } catch (error) {
      throw new AppError(
        error instanceof Error ? error.message : "Could not connect MDHUB",
        400,
      );
    }
  });
  app.post("/api/mdhub/disconnect", async (c) =>
    c.json(await mdhub.disconnect(c.get("owner"))),
  );
  app.get("/api/github", async (c) => c.json(await github.status(c.get("owner"))));
  app.post("/api/github/connect", async (c) => {
    const body = z
      .object({ token: z.string().trim().min(8).max(500) })
      .parse(await c.req.json());
    try {
      return c.json(await github.connect(c.get("owner"), body.token));
    } catch (error) {
      throw new AppError(
        error instanceof Error ? error.message : "Could not connect GitHub",
        400,
      );
    }
  });
  app.post("/api/github/disconnect", async (c) =>
    c.json(await github.disconnect(c.get("owner"))),
  );
  app.get("/api/mailbox", async (c) => c.json(await mailbox.view(c.get("owner"))));
  app.put("/api/mailbox", async (c) => {
    const body = z
      .object({
        displayName: z.string().trim().min(1).max(80).optional(),
        address: z.email().max(254).optional(),
        sendMode: z.enum(["platform", "smtp", "google"]).optional(),
        smtp: z
          .object({
            host: z.string().trim().min(1).max(255),
            port: z.number().int().min(1).max(65535),
            secure: z.boolean(),
            username: z.string().trim().min(1).max(255),
            password: z.string().min(1).max(1024).optional(),
          })
          .nullable()
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(await mailbox.update(c.get("owner"), body));
  });
  app.post("/api/mailbox/test", async (c) => c.json(await mailbox.test(c.get("owner"))));
  app.route("/api/agent", agentRoutes(agent));
  // 内部 LLM 网关：agent 的模型调用统一在此计量
  app.route("/internal/llm/v1", llmProxyRoutes(db));
  app.route("/internal/llm/trust3", llmProxyRoutes(db, { provider: "trust3" }));
  app.route("/api/computer", computerRoutes(computer, files));
  app.post("/api/push/register", async (c) => {
    const body = z
      .object({ token: z.string().min(8).max(512), platform: z.string().max(32).optional() })
      .parse(await c.req.json());
    await registerPushToken(db, c.get("owner"), body.token, body.platform);
    return c.json({ ok: true });
  });
  app.get("/api/calendars", async (c) => c.json(await workspace.calendars(c.get("owner"))));
  app.get("/api/calendar/events", async (c) => {
    const query = z
      .object({
        calendarId: z.string().min(1).max(1024).optional(),
        timeMin: z.iso.datetime({ offset: true }).optional(),
        timeMax: z.iso.datetime({ offset: true }).optional(),
      })
      .parse(c.req.query());
    if (
      query.timeMin &&
      query.timeMax &&
      (Date.parse(query.timeMax) <= Date.parse(query.timeMin) ||
        Date.parse(query.timeMax) - Date.parse(query.timeMin) > 366 * 86400000)
    )
      throw new AppError("Choose a calendar range between one moment and 366 days", 422);
    return c.json(await workspace.events(c.get("owner"), query));
  });
  app.get("/api/mail/threads/:id", async (c) =>
    c.json(await workspace.thread(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/actions", async (c) => {
    const input = proposalSchema.parse(await c.req.json());
    if (input.kind === "email.send")
      for (const id of input.data.attachmentIds) await files.get(c.get("owner"), id);
    return c.json(await actions.propose(c.get("owner"), input), 201);
  });
  app.post("/api/actions/:id/decide", async (c) => {
    const body = z
      .object({ hash: z.string(), decision: z.enum(["approve", "deny"]) })
      .parse(await c.req.json());
    return c.json(
      await actions.decide(c.get("owner"), c.req.param("id"), body.hash, body.decision),
    );
  });
  app.get("/api/drafts", async (c) => c.json(await db.list(c.get("owner"), "drafts")));
  app.post("/api/drafts", async (c) => {
    const body = emailDraftSchema.extend({ id: z.string().optional() }).parse(await c.req.json());
    const existing = body.id
      ? await db.get<{ createdAt: string }>(c.get("owner"), "drafts", body.id)
      : null;
    if (body.id && !existing) throw new AppError("Draft not found", 404);
    return c.json(
      await db.put(c.get("owner"), "drafts", {
        ...body,
        id: body.id ?? randomUUID(),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }),
      201,
    );
  });
  app.get("/api/main-thread", async (c) => {
    const owner = c.get("owner");
    await db.insertIfAbsent(owner, "conversation-settings", {
      id: "main",
      threadId: randomUUID(),
      existing: false,
    });
    const main = await db.get<{ threadId: string }>(owner, "conversation-settings", "main");
    if (!main) throw new AppError("Main conversation could not be loaded", 503);
    if (!intelligence) return c.json({ threadId: main.threadId, existing: true });
    try {
      await intelligence.getOrCreateThread({
        threadId: main.threadId,
        userId: owner,
        agentId: "default",
      });
    } catch {
      throw new AppError(
        "Main conversation is unavailable. Check the Rich Threads connection and try again.",
        502,
      );
    }
    return c.json({ threadId: main.threadId, existing: true });
  });
  app.get("/api/conversations", async (c) =>
    c.json({ conversations: await conversations.list(c.get("owner")) }),
  );
  app.patch("/api/conversations/:id", async (c) => {
    const body = z
      .object({
        title: z.string().trim().min(1).max(160).optional(),
        archived: z.boolean().optional(),
      })
      .parse(await c.req.json());
    return c.json(await conversations.patch(c.get("owner"), c.req.param("id"), body));
  });
  app.delete("/api/conversations/:id", async (c) =>
    c.json(await conversations.remove(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/conversation", async (c) =>
    c.json(await conversations.get(c.get("owner"), c.req.query("threadId") ?? "local-main")),
  );
  app.put("/api/conversation", async (c) => {
    const body = await c.req.json();
    const messages = z.array(z.unknown()).max(1000).parse(body.messages);
    for (const message of messages) MessageSchema.parse(message);
    const threadId =
      typeof body.threadId === "string" && body.threadId.trim()
        ? body.threadId
        : c.req.query("threadId") ?? "local-main";
    return c.json(await conversations.save(c.get("owner"), threadId, messages));
  });
  app.get("/api/files", async (c) => c.json(await files.list(c.get("owner"))));
  app.post("/api/files", async (c) => {
    const data = await c.req.parseBody();
    const file = data.file;
    if (!(file instanceof File)) throw new AppError("Choose a file");
    return c.json(
      await files.importUpload(
        c.get("owner"),
        file.name || "file",
        file.type || mimeForName(file.name || "file"),
        new Uint8Array(await file.arrayBuffer()),
        "Uploaded by you",
      ),
      201,
    );
  });
  app.get("/api/files/:id/content", async (c) => {
    const file = await files.get(c.get("owner"), c.req.param("id"));
    const mime = file.mimeType || "application/octet-stream";
    const inline =
      c.req.query("download") !== "1" &&
      (mime === "application/pdf" ||
        mime === "application/json" ||
        mime.startsWith("image/") ||
        mime.startsWith("text/"));
    c.header("Content-Type", mime);
    c.header("Accept-Ranges", "bytes");
    c.header(
      "Content-Disposition",
      `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    let range: { start: number; end: number } | undefined;
    const rangeHeader = c.req.header("range");
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        c.header("Content-Range", `bytes */${file.size}`);
        return c.body(null, 416);
      }
      const start = match[1] ? Number(match[1]) : Math.max(0, file.size - (Number(match[2]) || 0));
      const end = match[2] && match[1] ? Math.min(Number(match[2]), file.size - 1) : file.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= file.size) {
        c.header("Content-Range", `bytes */${file.size}`);
        return c.body(null, 416);
      }
      range = { start, end };
      c.header("Content-Range", `bytes ${start}-${end}/${file.size}`);
      c.header("Content-Length", String(end - start + 1));
      c.status(206);
    } else {
      c.header("Content-Length", String(file.size));
    }
    const { stream } = await files.stream(c.get("owner"), file.id, range);
    return c.body(Readable.toWeb(stream) as unknown as ReadableStream);
  });
  app.get("/api/files/:id/text", async (c) => {
    const owner = c.get("owner");
    const id = c.req.param("id");
    const file = await files.get(owner, id);
    const office = officePreviewKind(file.name, file.mimeType);
    if (office) {
      if (file.size > 60 * 1024 * 1024)
        throw new AppError("Office preview is limited to 60 MB", 413);
      const result = extractOfficeText(file.name, file.mimeType, await files.bytes(owner, id));
      return c.json({ kind: office, text: result?.text ?? "" });
    }
    const textLike =
      file.mimeType.startsWith("text/") ||
      file.mimeType === "application/json" ||
      file.mimeType === "application/xml" ||
      /\.(?:md|mdx|txt|log|csv|json|xml|ya?ml)$/i.test(file.name);
    if (!textLike) throw new AppError("This file type has no text preview", 422);
    if (file.size > 2 * 1024 * 1024)
      throw new AppError("Text preview is limited to 2 MB", 413);
    const bytes = await files.bytes(owner, id);
    return c.json({ kind: "text", text: Buffer.from(bytes).toString("utf8").slice(0, 200_000) });
  });
  app.get("/api/files/:id/preview", async (c) => {
    const owner = c.get("owner");
    const id = c.req.param("id");
    const file = await files.get(owner, id);
    if (!isHtmlArtifact(file)) throw new AppError("This file has no web preview", 404);
    const bytes = await files.bytes(owner, id);
    c.header("Content-Type", "text/html; charset=utf-8");
    c.header("Content-Security-Policy", siteCsp);
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    return c.body(bytes);
  });
  app.post("/api/files/:id/fill", async (c) => {
    const body = z
      .object({ fields: z.record(z.string(), z.union([z.string(), z.boolean()])) })
      .parse(await c.req.json());
    return c.json(await files.fill(c.get("owner"), c.req.param("id"), body.fields), 201);
  });
  app.post("/api/mail/import-attachment", async (c) => {
    const body = z.object({ reference: z.string() }).parse(await c.req.json());
    return c.json(await workspace.importAttachment(c.get("owner"), body.reference), 201);
  });
  app.post("/api/google/connect", async (c) => {
    const body = z.object({ capability: z.enum(["read", "write"]) }).parse(await c.req.json());
    if (config.mode === "sample") {
      await db.put(c.get("owner"), "settings", {
        id: "google",
        enabled: true,
        connectionId: randomUUID(),
      });
      return c.json({ url: null, connected: true });
    }
    // Only a deployment-allowlisted origin may become the hand-back target.
    const origin = c.req.header("origin");
    return c.json(
      await google.connect(
        c.get("owner"),
        body.capability === "write",
        origin && origins.has(origin) ? origin : undefined,
      ),
    );
  });
  app.post("/api/google/disconnect", async (c) => {
    if (config.mode === "sample")
      await db.put(c.get("owner"), "settings", { id: "google", enabled: false });
    else await google.disconnect(c.get("owner"));
    return c.json({ ok: true });
  });
  app.post("/api/browsers", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.create(c.get("owner"), body.url), 201);
  });
  app.get("/api/browsers/:id", async (c) => {
    const owner = c.get("owner");
    return c.json(browser.decorate(owner, await browser.get(owner, c.req.param("id"))));
  });
  app.post("/api/browsers/:id/navigate", async (c) => {
    const body = z.object({ url: z.url().max(4096) }).parse(await c.req.json());
    return c.json(await browser.navigate(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/close", async (c) =>
    c.json(await browser.close(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/read", async (c) =>
    c.json(await browser.read(c.get("owner"), c.req.param("id"))),
  );
  app.post("/api/browsers/:id/reopen", async (c) => {
    const raw = await c.req.text();
    const body = z.object({ url: z.url().max(4096).optional() }).parse(raw ? JSON.parse(raw) : {});
    return c.json(await browser.reopen(c.get("owner"), c.req.param("id"), body.url));
  });
  app.post("/api/browsers/:id/import-downloads", async (c) =>
    c.json(await browser.imports(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/preview", async (c) => {
    const response = await browser.preview(c.get("owner"), c.req.param("id"));
    c.header("Content-Type", "image/png");
    return c.body(await response.arrayBuffer());
  });
  app.get("/api/browsers/:id/stream", async (c) => {
    const response = await browser.stream(c.get("owner"), c.req.param("id"), c.req.raw.signal);
    return new Response(response.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  });
  app.get("/api/sites", async (c) =>
    c.json(decorateSites(c.get("owner"), await sites.list(c.get("owner")))),
  );
  app.get("/api/sites/:id", async (c) =>
    c.json(decorateSite(c.get("owner"), await sites.get(c.get("owner"), c.req.param("id")))),
  );
  app.get("/api/sites/:id/diff", async (c) => {
    const from = c.req.query("from");
    const to = c.req.query("to");
    return c.json(
      await sites.diff(c.get("owner"), c.req.param("id"), {
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      }),
    );
  });
  const serveArchive = async (
    c: Context,
    owner: string,
    siteId: string,
    versionId?: string,
  ) => {
    const archive = await sites.archive(owner, siteId, versionId);
    c.header("Content-Type", "application/zip");
    c.header(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(archive.filename)}`,
    );
    return c.body(new Uint8Array(archive.bytes));
  };
  app.get("/api/sites/:id/download", async (c) =>
    serveArchive(c, c.get("owner"), c.req.param("id")),
  );
  app.get("/api/sites/:id/versions/:versionId/download", async (c) =>
    serveArchive(c, c.get("owner"), c.req.param("id"), c.req.param("versionId")),
  );
  app.post("/api/sites/:id/domains", async (c) => {
    const body = z.object({ domain: z.string().trim().min(3).max(260) }).parse(await c.req.json());
    const result = await sites.bindDomain(c.get("owner"), c.req.param("id"), body.domain);
    return c.json({ ...result, site: decorateSite(c.get("owner"), result.site) }, 201);
  });
  app.post("/api/sites/:id/domains/:domain/verify", async (c) => {
    const result = await sites.verifyDomain(
      c.get("owner"),
      c.req.param("id"),
      c.req.param("domain"),
    );
    return c.json({ ...result, site: decorateSite(c.get("owner"), result.site) });
  });
  app.delete("/api/sites/:id/domains/:domain", async (c) => {
    const result = await sites.removeDomain(
      c.get("owner"),
      c.req.param("id"),
      c.req.param("domain"),
    );
    return c.json({ ...result, site: decorateSite(c.get("owner"), result.site) });
  });
  app.post("/api/sites/:id/rollback", async (c) => {
    const body = z.object({ versionId: z.string().min(1).max(64) }).parse(await c.req.json());
    return c.json(
      decorateSite(
        c.get("owner"),
        await sites.rollback(c.get("owner"), c.req.param("id"), body.versionId),
      ),
    );
  });
  app.delete("/api/sites/:id", async (c) => c.json(await sites.remove(c.get("owner"), c.req.param("id"))));
  app.get("/api/files/:id/shares", async (c) => {
    await files.get(c.get("owner"), c.req.param("id"));
    return c.json(await shares.list(c.get("owner"), c.req.param("id")));
  });
  app.post("/api/files/:id/shares", async (c) => {
    const body = z
      .object({ expiresInDays: z.number().int().min(1).max(30).optional() })
      .parse((await c.req.json().catch(() => ({}))) ?? {});
    return c.json(
      await shares.create(c.get("owner"), c.req.param("id"), body),
      201,
    );
  });
  app.delete("/api/shares/:id", async (c) =>
    c.json(await shares.remove(c.get("owner"), c.req.param("id"))),
  );
  app.get("/api/browsers/:id/console", async (c) => {
    const owner = c.get("owner");
    const id = c.req.param("id");
    const session = await browser.get(owner, id);
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' blob: data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    );
    return c.html(browser.console(owner, id, session.url));
  });
  app.post("/api/browsers/:id/console", async (c) => {
    await browser.input(c.get("owner"), c.req.param("id"), await c.req.json());
    return c.json({ ok: true });
  });
  app.all("/api/copilotkit/*", async (c) => {
    if (!agentConfigured(config))
      throw new AppError(
        "Configure a model and provider API key, or a valid AG-UI endpoint, to start chat",
        503,
      );
    let request = c.req.raw;
    if (c.req.method === "POST") {
      const raw = await c.req.text();
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {}
      let next = raw;
      if (
        body &&
        typeof body === "object" &&
        Array.isArray((body as { messages?: unknown }).messages)
      ) {
        const messages = (body as { messages: ToolAwareMessage[] }).messages;
        const repaired = repairToolHistory(messages);
        if (repaired.length !== messages.length) {
          (body as { messages: ToolAwareMessage[] }).messages = repaired;
          next = JSON.stringify(body);
        }
      }
      const headers = new Headers(c.req.raw.headers);
      headers.delete("content-length");
      request = new Request(c.req.url, {
        method: c.req.method,
        headers,
        body: next,
      });
    }
    const response = await runtime.fetch(request);
    // Runtime 1.70 emits SSE strings; a WHATWG Response body requires byte chunks.
    const encoder = new TextEncoder();
    const body = response.body?.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, headers: response.headers });
  });
  const webIndex = config.webDir
    ? await readFile(join(config.webDir, "index.html"), "utf8").catch(() => {
        throw new Error(`HYPERCODE_WEB_DIR does not contain index.html: ${config.webDir}`);
      })
    : undefined;
  if (webIndex && config.webDir) {
    // The desktop launcher opens /desktop?token=... once. The page writes the
    // local connection before the app bundle runs, so the workspace opens
    // without asking for an address or access key.
    app.get("/desktop", async (c) => {
      if (!config.desktopLaunchToken || c.req.query("token") !== config.desktopLaunchToken)
        throw new AppError("Desktop launch token is invalid", 401);
      const session = await auth.session(config.accessKey);
      await openWorkspace(session.owner);
      const connection = JSON.stringify({
        url: new URL(c.req.url).origin,
        token: session.token,
        ...(config.accessKey ? { accessKey: config.accessKey } : {}),
      });
      const script =
        `<script>try{localStorage.setItem("hypercode.connection.v1",` +
        `${JSON.stringify(connection)})}catch{}</script>`;
      return c.html(webIndex.replace(/<head([^>]*)>/i, (match) => `${match}${script}`));
    });
    app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
    app.use("/*", async (c, next) => {
      // Hashed bundles can be cached forever; the shell must revalidate so a
      // desktop update is visible on the next launch.
      c.header(
        "Cache-Control",
        c.req.path.startsWith("/_expo/static/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      );
      await next();
    });
    app.use("/*", serveStatic({ root: config.webDir }));
    app.get("*", (c) => c.html(webIndex));
  } else {
    app.get("/", (c) =>
      c.json({ name: "HyperCode", app: "http://localhost:8081", health: "/api/health" }),
    );
  }
  return {
    app,
    auth,
    files,
    actions,
    workspace,
    mailbox,
    agent,
    computer,
    pairing,
    awareness,
    mdhub,
    shares,
    sites,
  };
}
