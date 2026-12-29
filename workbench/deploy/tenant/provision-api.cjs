/**
 * HyperCode 开通服务（S4 HTTP 层）
 *
 * 监听 172.19.0.1:9900（与租户容器同网关），供 nginx /provision/ 反代。
 *
 * 接口：
 *   POST /signup          { email, password }        -> 创建账户，发送验证码
 *   POST /verify          { email, code }            -> 验证邮箱，返回 workspace
 *   POST /resend          { email }                  -> 重新发送验证码
 *   POST /login           { email, password }        -> 登录；未验证账户先发码
 *   POST /reset/request   { email }                  -> 发送重置密码验证码
 *   POST /reset/confirm   { email, code, password }  -> 重置密码并轮换 workspace key
 *   POST /delete          { email, password }        -> 删除账户与全部数据
 *   POST /stripe/webhook                             -> Stripe 付款回调
 *   GET  /tenants                                    -> 注册表（仅 admin token）
 *   GET  /health                                     -> 自检
 */
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const Trust3Sync = require("./trust3-sync.cjs");

const PORT = Number(process.env.PROVISION_PORT || 9900);
const HOST = process.env.PROVISION_HOST || "172.19.0.1";
const TOKEN = process.env.PROVISION_TOKEN || "";
const ADMIN_TOKEN = process.env.PROVISION_ADMIN_TOKEN || "";
const SCRIPT = process.env.PROVISION_SCRIPT || "/opt/hypercode/workbench/deploy/tenant/provision.sh";
const REGISTRY = process.env.PROVISION_REGISTRY || "/srv/hypercode/tenants/registry.json";
const USERS = process.env.PROVISION_USERS || "/srv/hypercode/tenants/users.json";
const AUTH_TOKENS =
  process.env.PROVISION_AUTH_TOKENS || "/srv/hypercode/tenants/auth-tokens.json";
const STRIPE_EVENTS =
  process.env.PROVISION_STRIPE_EVENTS || "/srv/hypercode/tenants/stripe-events.json";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
const SHARED_SIGNUP = process.env.SHARED_SIGNUP === "1";
const SHARED_RUNTIME_URL = (process.env.SHARED_RUNTIME_URL || "").replace(/\/+$/, "");
const SHARED_ADMIN_URL =
  process.env.SHARED_ADMIN_URL || "http://172.19.0.1:18100/api/admin/accounts";

function sharedAdminUrl(suffix) {
  return `${SHARED_ADMIN_URL.replace(/\/accounts\/?$/, "")}/${suffix.replace(/^\/+/, "")}`;
}
const SHARED_MAIL_URL = process.env.SHARED_MAIL_URL || sharedAdminUrl("mail/send");
const SHARED_DELETE_URL = process.env.SHARED_DELETE_URL || sharedAdminUrl("accounts/delete");
const SHARED_ROTATE_URL =
  process.env.SHARED_ROTATE_URL || sharedAdminUrl("accounts/rotate-key");
const SHARED_TRUST3_URL = process.env.SHARED_TRUST3_URL || sharedAdminUrl("accounts/trust3");

// 防滥用：按 IP 限流 + 全局租户上限（公开接口，必须限）
const RATE_LIMIT = Number(process.env.PROVISION_RATE_LIMIT || 3); // 每 IP 每小时
const RATE_WINDOW_MS = 60 * 60 * 1000;
const LOGIN_LIMIT = Number(process.env.PROVISION_LOGIN_LIMIT || 10); // 每 IP 每 15 分钟
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_LIMIT = Number(process.env.PROVISION_VERIFY_LIMIT || 20);
const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const RESEND_LIMIT = Number(process.env.PROVISION_RESEND_LIMIT || 10);
const RESEND_WINDOW_MS = 15 * 60 * 1000;
const RESEND_EMAIL_LIMIT = Number(process.env.PROVISION_RESEND_EMAIL_LIMIT || 3);
const RESET_LIMIT = Number(process.env.PROVISION_RESET_LIMIT || 10);
const RESET_WINDOW_MS = 15 * 60 * 1000;
const RESET_EMAIL_LIMIT = Number(process.env.PROVISION_RESET_EMAIL_LIMIT || 3);
const DELETE_LIMIT = Number(process.env.PROVISION_DELETE_LIMIT || 5);
const DELETE_WINDOW_MS = 60 * 60 * 1000;
const MAX_TENANTS = Number(process.env.PROVISION_MAX_TENANTS || 12); // 全局上限
const CODE_TTL_MS = Number(process.env.PROVISION_CODE_TTL_MS || 15 * 60 * 1000);
const CODE_RESEND_MS = Number(process.env.PROVISION_CODE_RESEND_MS || 60 * 1000);
const CODE_MAX_ATTEMPTS = Number(process.env.PROVISION_CODE_MAX_ATTEMPTS || 5);
const rateBuckets = new Map();
const loginBuckets = new Map();
const verifyBuckets = new Map();
const resendBuckets = new Map();
const resendEmailBuckets = new Map();
const resetBuckets = new Map();
const resetEmailBuckets = new Map();
const deleteBuckets = new Map();
const pendingEmails = new Set();

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 20_000) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function verifyStripe(raw, header, secret) {
  if (!secret) return false;
  const parts = String(header || "")
    .split(",")
    .reduce((acc, part) => {
      const [key, value] = part.split("=");
      if (key && value) acc[key.trim()] = value.trim();
      return acc;
    }, {});
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${parts.t}.${raw}`)
    .digest("hex");
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(parts.v1, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function tenantEnv(slug) {
  try {
    const text = fs.readFileSync(`/srv/hypercode/tenants/${slug}.env`, "utf8");
    const env = {};
    for (const line of text.split("\n")) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) env[match[1]] = match[2];
    }
    return env;
  } catch {
    return {};
  }
}

async function creditTenant(slug, months, event) {
  const tenant = readRegistry()[slug];
  if (!tenant) return { ok: false, error: "tenant not found" };
  const env = tenantEnv(slug);
  const secret = env.BILLING_WEBHOOK_SECRET;
  if (!secret) return { ok: false, error: "billing secret missing" };
  const owner = env.LLM_DEFAULT_OWNER || "tenant";
  const response = await fetch(`http://172.19.0.1:${tenant.port}/api/billing/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-billing-secret": secret },
    body: JSON.stringify({ owner, plan: "paid", months, event }),
  });
  if (!response.ok) {
    return { ok: false, error: `tenant credit failed: ${response.status}` };
  }
  return { ok: true };
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    // A missing file is the normal first-run case. A corrupt file must fail
    // loudly instead of being replaced with an empty account list.
    if (error && error.code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // best effort; the tenant directory is already root-only
  }
  fs.renameSync(tmp, file);
}

function readUsers() {
  return readJson(USERS, {});
}

function writeUsers(users) {
  writeJsonAtomic(USERS, users);
}

function readStripeEvents() {
  return readJson(STRIPE_EVENTS, {});
}

function markStripeEvent(key, result) {
  if (!key) return;
  const events = readStripeEvents();
  events[key] = { at: new Date().toISOString(), result: result || "ok" };
  const cutoff = Date.now() - 30 * 86400000;
  for (const [eventKey, value] of Object.entries(events)) {
    if (!value || !Number.isFinite(Date.parse(value.at || "")) || Date.parse(value.at) < cutoff) {
      delete events[eventKey];
    }
  }
  writeJsonAtomic(STRIPE_EVENTS, events);
}

function trust3RecordFor(result, previous) {
  if (!result || !result.ok || !result.record) return previous;
  return Trust3Sync.mergeRecord(previous, result.record);
}

function persistTrust3(email, user) {
  if (!user || !user.trust3) return;
  const latest = readUsers();
  if (!latest[email]) return;
  latest[email].trust3 = user.trust3;
  writeUsers(latest);
}

function trust3RoutePayload(user) {
  const t = user && user.trust3;
  if (!t || !t.userId) return null;
  const keys = (Array.isArray(t.keys) ? t.keys : [])
    .filter((key) => key && typeof key.apiKey === "string" && key.apiKey)
    .map((key) => {
      const groupId = Number(key.groupId);
      return {
        apiKey: key.apiKey,
        ...(Number.isInteger(groupId) && groupId > 0 ? { groupId } : {}),
        ...(key.platform ? { platform: String(key.platform) } : {}),
        ...(key.expiresAt ? { expiresAt: key.expiresAt } : {}),
      };
    });
  const legacyExpiry =
    t.groupExpiresAt || t.syncedPaidUntil || t.paidUntil || t.trialUntil || null;
  const primary = keys[0] || null;
  const apiKey = t.apiKey || (primary && primary.apiKey) || null;
  const groupId = Number(primary?.groupId ?? t.groupId);
  const keyExpiries = keys
    .map((key) => Date.parse(String(key.expiresAt || "")))
    .filter((value) => Number.isFinite(value));
  const maxExpiry = keyExpiries.length
    ? new Date(Math.max(...keyExpiries)).toISOString()
    : null;
  return {
    email: user.email,
    owner: user.owner,
    trust3ApiKey: apiKey,
    trust3GroupId: Number.isInteger(groupId) && groupId > 0 ? groupId : null,
    trust3Keys: keys,
    trust3ExpiresAt: maxExpiry || legacyExpiry || null,
  };
}

function tenantTrust3Target(user) {
  if (!user || !user.slug) return null;
  const tenant = readRegistry()[user.slug];
  if (!tenant || !tenant.port) return null;
  const env = tenantEnv(user.slug);
  return {
    url: `http://172.17.0.1:${tenant.port}/api/admin/accounts/trust3`,
    owner: env.LLM_DEFAULT_OWNER || "tenant",
  };
}

async function pushSharedTrust3(user) {
  if (!user) return;
  const payload = trust3RoutePayload(user);
  if (!payload) return;
  if (user.serverUrl && user.owner) {
    try {
      await sharedRequest(SHARED_TRUST3_URL, payload);
    } catch (error) {
      console.warn(`[trust3] shared route sync skipped: ${error.message}`);
    }
    return;
  }
  const target = tenantTrust3Target(user);
  if (!target) return;
  try {
    await sharedRequest(target.url, { ...payload, owner: target.owner, email: user.email });
    console.log(`[trust3] tenant route synced slug=${user.slug} keys=${payload.trust3Keys.length}`);
  } catch (error) {
    console.warn(`[trust3] tenant route sync skipped: ${error.message}`);
  }
}

async function syncTrust3OnSignup(email, password, user) {
  try {
    const result = await Trust3Sync.syncOnSignup({ email, password });
    if (!result.ok) return;
    user.trust3 = trust3RecordFor(result, user.trust3);
    console.log(
      `[trust3] signup user=${result.record?.userId ?? "?"} created=${Boolean(result.created)} key=${Boolean(result.record?.keyId)}${result.keyError ? " keyError=" + String(result.keyError).slice(0, 80) : ""}`,
    );
    if (result.paidSubscription) {
      try {
        await upgradeSharedFromTrust3(user, result.paidSubscription);
      } catch (error) {
        console.warn(`[trust3] shared plan sync failed: ${error.message}`);
      }
    }
  } catch (error) {
    console.warn(`[trust3] signup sync skipped: ${error.message}`);
  }
}

async function upgradeSharedFromTrust3(user, paid) {
  if (!paid || !user.serverUrl || !user.owner || !user.accessKey) return;
  const previous = user.trust3 && user.trust3.syncedSubscriptionId;
  const syncedUntil = user.trust3 && user.trust3.syncedPaidUntil;
  if (
    previous &&
    Number(previous) === Number(paid.id) &&
    (!paid.expiresAt || syncedUntil === paid.expiresAt)
  ) {
    return;
  }
  const accessKeyHash = crypto.createHash("sha256").update(user.accessKey).digest("hex");
  const payload = {
    email: user.email,
    owner: user.owner,
    accessKeyHash,
    plan: "paid",
  };
  if (paid.expiresAt) payload.expiresAt = paid.expiresAt;
  await sharedRequest(SHARED_ADMIN_URL, payload);
  user.trust3 = Trust3Sync.mergeRecord(user.trust3, {
    syncedSubscriptionId: paid.id,
    syncedPaidUntil: paid.expiresAt,
    paidSubscriptionId: paid.id,
    ...(paid.expiresAt ? { paidUntil: paid.expiresAt } : {}),
  });
  console.log(
    `[trust3] shared plan upgraded owner=${user.owner} subscription=${paid.id}${paid.expiresAt ? " until=" + paid.expiresAt : ""}`,
  );
}

async function downgradeSharedFromTrust3(user) {
  if (!user || !user.serverUrl || !user.owner || !user.accessKey) return;
  if (!user.trust3 || !user.trust3.syncedSubscriptionId) return;
  const accessKeyHash = crypto.createHash("sha256").update(user.accessKey).digest("hex");
  await sharedRequest(SHARED_ADMIN_URL, {
    email: user.email,
    owner: user.owner,
    accessKeyHash,
    plan: "free",
  });
  user.trust3 = Trust3Sync.mergeRecord(user.trust3, {
    syncedSubscriptionId: undefined,
    syncedPaidUntil: undefined,
    groupExpiresAt: new Date().toISOString(),
  });
  console.log(`[trust3] shared plan downgraded to free owner=${user.owner}`);
}

async function syncTrust3OnLogin(email, password, user) {
  try {
    const result = await Trust3Sync.syncOnLogin({ email, password, existing: user.trust3 });
    if (!result.ok) return;
    user.trust3 = trust3RecordFor(result, user.trust3);
    console.log(
      `[trust3] login user=${result.record?.userId ?? "?"} created=${Boolean(result.created)} key=${Boolean(result.record?.keyId)}${result.keyError ? " keyError=" + String(result.keyError).slice(0, 80) : ""}`,
    );
    let paid = result.paidSubscription;
    if (Number(user.trust3.pendingPaidMonths || 0) > 0) {
      const synced = await retryPendingTrust3PaidPlan(email, user);
      if (synced) {
        paid = {
          id: user.trust3.syncedSubscriptionId,
          groupId: Number(user.trust3.groupId),
          expiresAt: user.trust3.syncedPaidUntil,
        };
      }
    }
    if (paid) {
      try {
        await upgradeSharedFromTrust3(user, paid);
      } catch (error) {
        console.warn(`[trust3] shared plan sync failed: ${error.message}`);
      }
    } else if (
      user.trust3 &&
      user.trust3.syncedSubscriptionId &&
      Number(user.trust3.pendingPaidMonths || 0) === 0
    ) {
      try {
        await downgradeSharedFromTrust3(user);
      } catch (error) {
        console.warn(`[trust3] shared plan downgrade failed: ${error.message}`);
      }
    }
  } catch (error) {
    console.warn(`[trust3] login sync skipped: ${error.message}`);
  }
}

async function syncTrust3Password(email, password, user) {
  try {
    if (!user.trust3 || !user.trust3.userId) {
      await syncTrust3OnLogin(email, password, user);
      return;
    }
    if (user.trust3.owned) await Trust3Sync.syncPassword({ email, password, existing: user.trust3 });
  } catch (error) {
    console.warn(`[trust3] password sync skipped: ${error.message}`);
  }
}

async function syncTrust3OnDelete(email, user, password) {
  try {
    const result = await Trust3Sync.removeUser({ email, password, existing: user.trust3 });
    if (result.ok) {
      console.log(
        `[trust3] delete action=${result.action || "ok"}${result.keyRevoked ? " keyRevoked=true" : ""}`,
      );
    }
  } catch (error) {
    console.warn(`[trust3] delete sync skipped: ${error.message}`);
  }
}

async function syncTrust3PaidPlan(email, months, user) {
  try {
    const result = await Trust3Sync.syncPaidPlan({ email, months, existing: user.trust3 });
    if (result.ok) {
      user.trust3 = trust3RecordFor(result, user.trust3);
      console.log(`[trust3] paid plan synced user=${result.record?.userId ?? "?"} months=${months}`);
      return true;
    }
    console.log(`[trust3] paid plan sync queued: ${result.reason || "unavailable"}`);
  } catch (error) {
    console.warn(`[trust3] paid plan sync queued: ${error.message}`);
  }
  const pending =
    Math.max(0, Number(user.trust3 && user.trust3.pendingPaidMonths) || 0) +
    Math.max(1, Number(months) || 1);
  user.trust3 = Trust3Sync.mergeRecord(user.trust3, {
    pendingPaidMonths: pending,
    pendingPaidAt: new Date().toISOString(),
  });
  return false;
}

async function retryPendingTrust3PaidPlan(email, user) {
  const pending = Math.max(0, Number(user.trust3 && user.trust3.pendingPaidMonths) || 0);
  if (!pending) return false;
  try {
    const result = await Trust3Sync.syncPaidPlan({ email, months: pending, existing: user.trust3 });
    if (!result.ok) {
      console.log(`[trust3] pending paid plan waiting: ${result.reason || "unavailable"}`);
      return false;
    }
    user.trust3 = trust3RecordFor(result, user.trust3);
    console.log(`[trust3] pending paid plan synced user=${result.record?.userId ?? "?"} months=${pending}`);
    return true;
  } catch (error) {
    console.warn(`[trust3] pending paid plan retry skipped: ${error.message}`);
    return false;
  }
}

let trust3PlanSyncRunning = false;

/**
 * Reconcile HyperCode Cloud paid plans with Trust3 subscriptions bought on
 * trust3.pro (the single billing portal). Paid subscriptions are fetched by
 * group, so each cycle costs two admin API calls regardless of user count.
 */
async function syncTrust3Plans() {
  if (trust3PlanSyncRunning || !Trust3Sync.status().enabled) return;
  trust3PlanSyncRunning = true;
  try {
    const active = await Trust3Sync.activePaidSubscriptions();
    for (const email of Object.keys(readUsers())) {
      const snapshot = readUsers()[email];
      const linked = snapshot && snapshot.trust3;
      if (!snapshot || !linked || !linked.userId) continue;
      const hasSharedTarget = Boolean(snapshot.serverUrl && snapshot.owner);
      if (!hasSharedTarget && !tenantTrust3Target(snapshot)) continue;
      const paid = active.get(Number(linked.userId)) || null;
      try {
        if (paid) {
          const paidInfo = {
            id: paid.id,
            groupId: Number(paid.group_id),
            expiresAt: paid.expires_at || paid.expiresAt,
          };
          const current = readUsers()[email];
          const t = current && current.trust3;
          if (!current || !t) continue;
          const needsSync =
            Number(t.syncedSubscriptionId) !== Number(paidInfo.id) ||
            t.syncedPaidUntil !== paidInfo.expiresAt ||
            Number(t.paidSubscriptionId) !== Number(paidInfo.id) ||
            t.paidUntil !== paidInfo.expiresAt ||
            (Boolean(t.keyId) && Number(t.groupId) !== paidInfo.groupId);
          if (!needsSync) continue;
          const applied = await Trust3Sync.applyPaidSubscription({
            email,
            existing: t,
            subscription: paid,
          });
          if (!applied.ok || !applied.record) continue;
          current.trust3 = applied.record;
          persistTrust3(email, current);
          if (applied.keyError) {
            console.warn(`[trust3] key group update pending for user=${linked.userId}`);
          }
          await upgradeSharedFromTrust3(current, paidInfo);
          persistTrust3(email, current);
          await pushSharedTrust3(current);
          console.log(
            `[trust3] synced paid plan from Trust3 user=${linked.userId} group=${paidInfo.groupId}`,
          );
        } else if (linked.syncedSubscriptionId) {
          const current = readUsers()[email];
          if (!current || !current.trust3 || !current.trust3.syncedSubscriptionId) continue;
          await downgradeSharedFromTrust3(current);
          persistTrust3(email, current);
          await pushSharedTrust3(current);
        }
      } catch (error) {
        console.warn(`[trust3] plan sync failed for user=${linked.userId}: ${error.message}`);
      }
    }
  } catch (error) {
    console.warn(`[trust3] plan sync skipped: ${error.message}`);
  } finally {
    trust3PlanSyncRunning = false;
  }
}

const TRUST3_SYNC_RAW = Number(process.env.TRUST3_SYNC_INTERVAL_SEC ?? 15);
const TRUST3_SYNC_INTERVAL_MS =
  Number.isFinite(TRUST3_SYNC_RAW) && TRUST3_SYNC_RAW > 0
    ? Math.max(5, TRUST3_SYNC_RAW) * 1000
    : 0;
if (TRUST3_SYNC_INTERVAL_MS > 0) {
  setTimeout(() => void syncTrust3Plans(), 5000).unref?.();
  setInterval(() => void syncTrust3Plans(), TRUST3_SYNC_INTERVAL_MS).unref?.();
}

function readTokens() {
  return readJson(AUTH_TOKENS, {});
}

function writeTokens(tokens) {
  writeJsonAtomic(AUTH_TOKENS, tokens);
}

function sameHash(a, b) {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function allow(buckets, key, limit, windowMs) {
  const now = Date.now();
  const bucket = buckets.get(key);
  let ok = true;
  if (!bucket || now - bucket.start > windowMs) {
    buckets.set(key, { start: now, count: 1 });
  } else if (bucket.count >= limit) {
    ok = false;
  } else {
    bucket.count += 1;
  }
  // Bound memory if a botnet rotates source addresses.
  if (buckets.size > 5000) {
    for (const [entryKey, value] of buckets) {
      if (now - value.start > windowMs) buckets.delete(entryKey);
    }
  }
  return ok;
}

function remoteIp(req) {
  return (
    String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress ||
    "unknown"
  );
}

function readRegistry() {
  return readJson(REGISTRY, {});
}

function writeRegistry(registry) {
  writeJsonAtomic(REGISTRY, registry);
}

function tokenKey(email, kind) {
  return `${kind}:${email}`;
}

function codeHash(email, kind, code) {
  return crypto
    .createHmac("sha256", ADMIN_TOKEN || "hypercode-provision")
    .update(`${kind}:${email}:${code}`)
    .digest("hex");
}

function pruneTokens(tokens, now) {
  for (const [key, value] of Object.entries(tokens)) {
    if (!value || !value.expiresAt || value.expiresAt < now) delete tokens[key];
  }
}

function issueCode(email, kind) {
  const now = Date.now();
  const tokens = readTokens();
  pruneTokens(tokens, now);
  const key = tokenKey(email, kind);
  const previous = tokens[key];
  if (previous && now - previous.createdAt < CODE_RESEND_MS) {
    return {
      code: null,
      retryAfter: Math.max(1, Math.ceil((CODE_RESEND_MS - (now - previous.createdAt)) / 1000)),
    };
  }
  const code = String(crypto.randomInt(100000, 1000000));
  tokens[key] = {
    email,
    kind,
    codeHash: codeHash(email, kind, code),
    createdAt: now,
    expiresAt: now + CODE_TTL_MS,
    attempts: 0,
  };
  writeTokens(tokens);
  return { code };
}

function checkCode(email, kind, code) {
  const now = Date.now();
  const tokens = readTokens();
  pruneTokens(tokens, now);
  const key = tokenKey(email, kind);
  const entry = tokens[key];
  if (!entry || entry.expiresAt < now) {
    if (entry) {
      delete tokens[key];
      writeTokens(tokens);
    }
    return { ok: false, reason: "expired" };
  }
  entry.attempts = Number(entry.attempts || 0) + 1;
  const expected = Buffer.from(entry.codeHash, "hex");
  const actual = Buffer.from(codeHash(email, kind, String(code || "").trim()), "hex");
  const match =
    expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!match) {
    if (entry.attempts >= CODE_MAX_ATTEMPTS) {
      delete tokens[key];
      writeTokens(tokens);
      return { ok: false, reason: "locked" };
    }
    writeTokens(tokens);
    return {
      ok: false,
      reason: "invalid",
      attemptsLeft: CODE_MAX_ATTEMPTS - entry.attempts,
    };
  }
  delete tokens[key];
  writeTokens(tokens);
  return { ok: true };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

async function sendCodeEmail(email, kind, code) {
  if (!ADMIN_TOKEN) throw new Error("provision admin token is not configured");
  const verifying = kind === "verify";
  const subject = verifying
    ? "Your HyperCode verification code"
    : "Reset your HyperCode password";
  const action = verifying ? "verify your email" : "reset your password";
  const text = [
    `Your HyperCode code is ${code}.`,
    "",
    `Use it to ${action}. The code expires in 15 minutes.`,
    "",
    "If you did not request this, you can ignore this email.",
    "",
    "HyperCode support: support@awareliquid.ai",
  ].join("\n");
  const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#16181c;line-height:1.6;padding:24px">
    <h2 style="margin:0 0 12px">HyperCode</h2>
    <p>Use this code to ${escapeHtml(action)}:</p>
    <p style="font-size:30px;font-weight:700;letter-spacing:8px;margin:20px 0">${escapeHtml(code)}</p>
    <p>The code expires in 15 minutes. If you did not request it, you can ignore this email.</p>
    <p style="color:#6b7280;font-size:13px">Need help? support@awareliquid.ai</p>
  </body></html>`;
  const response = await fetch(SHARED_MAIL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-provision-secret": ADMIN_TOKEN,
    },
    body: JSON.stringify({ to: email, subject, text, html }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`mail delivery failed: ${response.status}`);
  }
}

async function notifyCode(email, kind) {
  const issued = issueCode(email, kind);
  if (!issued.code) return { sent: false, retryAfter: issued.retryAfter };
  try {
    await sendCodeEmail(email, kind, issued.code);
    return { sent: true };
  } catch (error) {
    console.error(`[mail] ${kind} code to ${email} failed: ${error.message}`);
    return { sent: false, error: "mail_failed" };
  }
}

async function sharedRequest(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-provision-secret": ADMIN_TOKEN,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const error = new Error(`shared ${url} -> ${response.status} ${text.slice(0, 200)}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

function removeTokensFor(email) {
  const tokens = readTokens();
  let changed = false;
  for (const [key, value] of Object.entries(tokens)) {
    if (value && value.email === email) {
      delete tokens[key];
      changed = true;
    }
  }
  if (changed) writeTokens(tokens);
}

function verificationResponse(res, email, result) {
  return json(res, 200, {
    ok: true,
    needsVerification: true,
    email,
    emailSent: result.sent === true,
    ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }
    if (TOKEN) {
      const auth = String(req.headers.authorization || "");
      if (auth !== `Bearer ${TOKEN}`) return json(res, 401, { error: "unauthorized" });
    }

    const url = new URL(req.url || "/", "http://localhost");
    const ip = remoteIp(req);

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/stripe/webhook") {
      const raw = await readRawBody(req);
      if (!verifyStripe(raw, req.headers["stripe-signature"], STRIPE_WEBHOOK_SECRET)) {
        return json(res, 400, { error: "invalid signature" });
      }
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      if (event.type !== "checkout.session.completed") {
        return json(res, 200, { ok: true, ignored: event.type });
      }
      const session = event.data?.object || {};
      const fields = Array.isArray(session.custom_fields) ? session.custom_fields : [];
      const emailField = fields.find((field) => field.key === "email");
      const email = normalizeEmail(
        emailField?.text?.value || session.customer_details?.email || "",
      );
      const eventKey = String(event.id || session.id || "").trim();
      if (eventKey && readStripeEvents()[eventKey]) {
        console.log(`[stripe] duplicate event ${eventKey} ignored`);
        return json(res, 200, { ok: true, duplicate: true });
      }
      const user = readUsers()[email];
      if (!user) {
        console.log(`[stripe] paid but no account for ${email || "(no email)"}`);
        markStripeEvent(eventKey, "unmatched");
        return json(res, 200, { ok: true, matched: false });
      }
      const months = Math.max(1, Number(session.metadata?.months || 1));
      try {
        if (user.serverUrl && user.accessKey && user.owner) {
          const accessKeyHash = crypto.createHash("sha256").update(user.accessKey).digest("hex");
          await sharedRequest(SHARED_ADMIN_URL, {
            email,
            owner: user.owner,
            accessKeyHash,
            plan: "paid",
            months,
          });
          console.log(`[stripe] credited shared ${user.owner} for ${months} month(s)`);
          await syncTrust3PaidPlan(email, months, user);
          persistTrust3(email, user);
          await pushSharedTrust3(user);
          markStripeEvent(eventKey, "shared");
          return json(res, 200, { ok: true, shared: true, owner: user.owner, months });
        }
        const result = await creditTenant(user.slug, months, "stripe.checkout.completed");
        if (!result.ok) {
          console.error(`[stripe] credit failed for ${user.slug}: ${result.error}`);
          return json(res, 500, { error: result.error });
        }
        console.log(`[stripe] credited ${user.slug} for ${months} month(s)`);
        await syncTrust3PaidPlan(email, months, user);
        persistTrust3(email, user);
        await pushSharedTrust3(user);
        markStripeEvent(eventKey, user.slug || "tenant");
        return json(res, 200, { ok: true, slug: user.slug, months });
      } catch (error) {
        const target = user.owner || user.slug;
        console.error(`[stripe] credit error for ${target}: ${error.message}`);
        return json(res, 500, { error: "credit failed" });
      }
    }

    if (req.method === "GET" && url.pathname === "/tenants") {
      if (!ADMIN_TOKEN) return json(res, 404, { error: "not found" });
      const auth = String(req.headers.authorization || "");
      if (auth !== `Bearer ${ADMIN_TOKEN}`) return json(res, 401, { error: "unauthorized" });
      return json(res, 200, readRegistry());
    }

    if (req.method === "POST" && url.pathname === "/login") {
      if (!allow(loginBuckets, ip, LOGIN_LIMIT, LOGIN_WINDOW_MS)) {
        return json(res, 429, { error: "Too many sign-in attempts. Try again in a few minutes." });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      const wantsVerification = body.verification === true;
      if (!validEmail(email) || !password) {
        return json(res, 401, { error: "Email or password is incorrect." });
      }
      const user = readUsers()[email];
      if (!user || !user.salt || !user.hash) {
        return json(res, 401, { error: "Email or password is incorrect." });
      }
      const candidate = hashPassword(password, user.salt);
      if (!sameHash(candidate, user.hash)) {
        return json(res, 401, { error: "Email or password is incorrect." });
      }
      // Old app builds do not know about verification; let them keep working
      // until they are below the supported version floor.
      if (wantsVerification && user.verified === false && user.serverUrl && user.owner) {
        const result = await notifyCode(email, "verify");
        return verificationResponse(res, email, result);
      }
      await syncTrust3OnLogin(email, password, user);
      persistTrust3(email, user);
      await pushSharedTrust3(user);
      if (user.serverUrl && user.accessKey) {
        return json(res, 200, { ok: true, serverUrl: user.serverUrl, accessKey: user.accessKey });
      }
      const tenant = readRegistry()[user.slug];
      if (!tenant || !tenant.accessKey) {
        return json(res, 503, { error: "Your workspace is not ready yet. Try again in a moment." });
      }
      return json(res, 200, { ok: true, slug: user.slug, accessKey: tenant.accessKey });
    }

    if (req.method === "POST" && url.pathname === "/verify") {
      if (!allow(verifyBuckets, ip, VERIFY_LIMIT, VERIFY_WINDOW_MS)) {
        return json(res, 429, { error: "Too many attempts. Try again in a few minutes." });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      const code = String(body.code || "").trim();
      if (!validEmail(email) || !/^\d{6}$/.test(code)) {
        return json(res, 400, { error: "Enter the 6-digit code from your email." });
      }
      const users = readUsers();
      const user = users[email];
      if (!user) {
        return json(res, 400, { error: "That code is incorrect or has expired." });
      }
      if (user.verified !== false) {
        if (user.serverUrl && user.accessKey) {
          return json(res, 200, {
            ok: true,
            serverUrl: user.serverUrl,
            accessKey: user.accessKey,
          });
        }
        return json(res, 409, { error: "This account does not need email verification." });
      }
      if (!user.serverUrl || !user.owner) {
        return json(res, 409, {
          error: "This workspace predates email verification. Sign in or contact support.",
        });
      }
      const result = checkCode(email, "verify", code);
      if (!result.ok) {
        const message =
          result.reason === "locked"
            ? "Too many incorrect codes. Request a new one."
            : "That code is incorrect or has expired.";
        return json(res, result.reason === "locked" ? 429 : 400, { error: message });
      }
      user.verified = true;
      user.verifiedAt = new Date().toISOString();
      // Provision/link Trust3 only after email ownership is proven. Clients that
      // do not resend the password here are linked on the next sign-in instead.
      const passwordCandidate =
        typeof body.password === "string" && body.password.length <= 256 ? body.password : "";
      if (
        passwordCandidate &&
        user.salt &&
        user.hash &&
        sameHash(hashPassword(passwordCandidate, user.salt), user.hash)
      ) {
        await syncTrust3OnLogin(email, passwordCandidate, user);
      }
      const latestUsers = readUsers();
      const latestUser = latestUsers[email] || user;
      latestUser.verified = true;
      latestUser.verifiedAt = user.verifiedAt;
      if (user.trust3) latestUser.trust3 = user.trust3;
      latestUsers[email] = latestUser;
      writeUsers(latestUsers);
      await pushSharedTrust3(latestUser);
      return json(res, 200, {
        ok: true,
        serverUrl: user.serverUrl,
        accessKey: user.accessKey,
      });
    }

    if (req.method === "POST" && url.pathname === "/resend") {
      if (!allow(resendBuckets, ip, RESEND_LIMIT, RESEND_WINDOW_MS)) {
        return json(res, 200, { ok: true });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      if (validEmail(email) && allow(resendEmailBuckets, email, RESEND_EMAIL_LIMIT, RESEND_WINDOW_MS)) {
        const user = readUsers()[email];
        if (user && user.verified === false && user.serverUrl && user.owner) {
          await notifyCode(email, "verify");
        }
      }
      // Generic response: never reveal whether an account exists.
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/reset/request") {
      if (!allow(resetBuckets, ip, RESET_LIMIT, RESET_WINDOW_MS)) {
        return json(res, 200, { ok: true });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      if (validEmail(email) && allow(resetEmailBuckets, email, RESET_EMAIL_LIMIT, RESET_WINDOW_MS)) {
        const user = readUsers()[email];
        if (user) await notifyCode(email, "reset");
      }
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/reset/confirm") {
      if (!allow(resetBuckets, ip, RESET_LIMIT, RESET_WINDOW_MS)) {
        return json(res, 429, { error: "Too many attempts. Try again in a few minutes." });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      const code = String(body.code || "").trim();
      const password = String(body.password || "");
      if (!validEmail(email)) {
        return json(res, 400, { error: "Enter a valid email address." });
      }
      if (!/^\d{6}$/.test(code)) {
        return json(res, 400, { error: "Enter the 6-digit code from your email." });
      }
      if (password.length < 8) {
        return json(res, 400, { error: "Password must be at least 8 characters." });
      }
      if (password.length > 256) {
        return json(res, 400, { error: "Password is too long." });
      }
      const users = readUsers();
      const user = users[email];
      if (!user) {
        return json(res, 400, { error: "That code is incorrect or has expired." });
      }
      const result = checkCode(email, "reset", code);
      if (!result.ok) {
        const message =
          result.reason === "locked"
            ? "Too many incorrect codes. Request a new one."
            : "That code is incorrect or has expired.";
        return json(res, result.reason === "locked" ? 429 : 400, { error: message });
      }
      const salt = crypto.randomBytes(16).toString("hex");
      user.salt = salt;
      user.hash = hashPassword(password, salt);
      user.verified = true;
      user.passwordChangedAt = new Date().toISOString();
      if (user.serverUrl && user.owner) {
        const accessKey = crypto.randomBytes(24).toString("hex");
        const accessKeyHash = crypto.createHash("sha256").update(accessKey).digest("hex");
        try {
          await sharedRequest(SHARED_ROTATE_URL, {
            email,
            owner: user.owner,
            accessKeyHash,
          });
        } catch (error) {
          console.error(`[reset] rotate failed for ${user.owner}: ${error.message}`);
          return json(res, 502, {
            error: "Could not update your workspace key. Please try again or contact support.",
          });
        }
        user.accessKey = accessKey;
        const latestUsers = readUsers();
        const latestUser = latestUsers[email] || user;
        latestUser.salt = salt;
        latestUser.hash = user.hash;
        latestUser.verified = true;
        latestUser.passwordChangedAt = user.passwordChangedAt;
        latestUser.accessKey = accessKey;
        latestUsers[email] = latestUser;
        writeUsers(latestUsers);
        await syncTrust3Password(email, password, user);
        persistTrust3(email, user);
        await pushSharedTrust3(user);
        removeTokensFor(email);
        return json(res, 200, {
          ok: true,
          serverUrl: user.serverUrl,
          accessKey,
        });
      }
      const latestUsers = readUsers();
      const latestUser = latestUsers[email] || user;
      latestUser.salt = salt;
      latestUser.hash = user.hash;
      latestUser.verified = true;
      latestUser.passwordChangedAt = user.passwordChangedAt;
      latestUsers[email] = latestUser;
      writeUsers(latestUsers);
      await syncTrust3Password(email, password, user);
      persistTrust3(email, user);
      await pushSharedTrust3(user);
      removeTokensFor(email);
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/delete") {
      if (!allow(deleteBuckets, ip, DELETE_LIMIT, DELETE_WINDOW_MS)) {
        return json(res, 429, { error: "Too many attempts. Try again later." });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      if (!validEmail(email) || !password) {
        return json(res, 401, { error: "Email or password is incorrect." });
      }
      const users = readUsers();
      const user = users[email];
      if (!user || !user.salt || !user.hash) {
        return json(res, 401, { error: "Email or password is incorrect." });
      }
      if (!sameHash(hashPassword(password, user.salt), user.hash)) {
        return json(res, 401, { error: "Email or password is incorrect." });
      }
      if (!user.serverUrl || !user.owner) {
        return json(res, 409, {
          error: "This workspace was created before self-service deletion. Email support@awareliquid.ai.",
        });
      }
      try {
        await sharedRequest(SHARED_DELETE_URL, { owner: user.owner, email });
      } catch (error) {
        if (error.status !== 404) {
          console.error(`[delete] shared delete failed for ${user.owner}: ${error.message}`);
          return json(res, 502, {
            error: "Could not delete the workspace. Please try again or contact support.",
          });
        }
      }
      await syncTrust3OnDelete(email, user, password);
      const latestUsers = readUsers();
      delete latestUsers[email];
      writeUsers(latestUsers);
      removeTokensFor(email);
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/signup") {
      if (!allow(rateBuckets, ip, RATE_LIMIT, RATE_WINDOW_MS)) {
        return json(res, 429, { error: "Too many workspaces from this network. Try again later." });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      const wantsVerification = body.verification === true;
      if (!validEmail(email)) {
        return json(res, 400, { error: "Enter a valid email address." });
      }
      if (password.length < 8) {
        return json(res, 400, { error: "Password must be at least 8 characters." });
      }
      if (password.length > 256) {
        return json(res, 400, { error: "Password is too long." });
      }
      const users = readUsers();
      if (users[email]) {
        if (
          wantsVerification &&
          users[email].verified === false &&
          users[email].serverUrl &&
          users[email].owner
        ) {
          const result = await notifyCode(email, "verify");
          return verificationResponse(res, email, result);
        }
        return json(res, 409, {
          error: "An account with this email already exists. Sign in instead.",
          code: "EMAIL_EXISTS",
        });
      }
      if (pendingEmails.has(email)) {
        return json(res, 409, {
          error: "This account is being created. Try again in a moment.",
          code: "EMAIL_PENDING",
        });
      }
      if (SHARED_SIGNUP && SHARED_RUNTIME_URL) {
        pendingEmails.add(email);
        try {
          const accessKey = crypto.randomBytes(24).toString("hex");
          const accessKeyHash = crypto.createHash("sha256").update(accessKey).digest("hex");
          const owner = `u-${accessKeyHash.slice(0, 12)}`;
          try {
            await sharedRequest(SHARED_ADMIN_URL, {
              email,
              owner,
              accessKeyHash,
              plan: "free",
            });
          } catch (error) {
            console.error(`[shared] account upsert failed: ${error.message}`);
            return json(res, 500, { error: "Could not create your account. Please try again." });
          }
          const salt = crypto.randomBytes(16).toString("hex");
          const newUser = {
            email,
            salt,
            hash: hashPassword(password, salt),
            owner,
            serverUrl: SHARED_RUNTIME_URL,
            accessKey,
            verified: !wantsVerification,
            createdAt: new Date().toISOString(),
          };
          // Email-verification signups are linked to Trust3 only after the code
          // is confirmed (see /verify), matching Trust3's verified-signup rule.
          if (!wantsVerification) await syncTrust3OnSignup(email, password, newUser);
          const latestUsers = readUsers();
          latestUsers[email] = newUser;
          writeUsers(latestUsers);
          if (!wantsVerification) {
            await pushSharedTrust3(newUser);
            return json(res, 200, {
              ok: true,
              serverUrl: SHARED_RUNTIME_URL,
              accessKey,
            });
          }
          const result = await notifyCode(email, "verify");
          return verificationResponse(res, email, result);
        } finally {
          pendingEmails.delete(email);
        }
      }
      const existing = readRegistry();
      if (Object.keys(existing).length >= MAX_TENANTS) {
        return json(res, 503, { error: "Workspace limit reached. Please contact support." });
      }

      const domain = body.domain ? String(body.domain).trim() : "";
      let slug = "ws-" + crypto.randomBytes(6).toString("hex");
      while (existing[slug]) slug = "ws-" + crypto.randomBytes(6).toString("hex");

      pendingEmails.add(email);
      try {
        const args = [SCRIPT, slug];
        if (domain) args.push("--domain", domain);

        const child = spawn("bash", args, { env: process.env });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d.toString()));
        child.stderr.on("data", (d) => (err += d.toString()));
        const code = await new Promise((resolve) => child.on("close", resolve));
        if (code !== 0) {
          return json(res, 500, { error: "Could not create the workspace. Please try again." });
        }

        const registry = readRegistry();
        const accessKey = registry[slug]?.accessKey || (out.match(/ACCESS_KEY=([a-f0-9]{32,})/) || [])[1];
        if (!accessKey) {
          return json(res, 500, {
            error: "The workspace was created without an access key. Please contact support.",
          });
        }

        const salt = crypto.randomBytes(16).toString("hex");
        const newUser = {
          email,
          salt,
          hash: hashPassword(password, salt),
          slug,
          verified: true,
          createdAt: new Date().toISOString(),
        };
        await syncTrust3OnSignup(email, password, newUser);
        // Re-read before writing: two different accounts may finish provisioning
        // at the same time, and the earlier snapshot must not overwrite them.
        const latestUsers = readUsers();
        latestUsers[email] = newUser;
        writeUsers(latestUsers);

        if (registry[slug]) {
          registry[slug].email = email;
          writeRegistry(registry);
        }
        return json(res, 200, { ok: true, slug, accessKey });
      } finally {
        pendingEmails.delete(email);
      }
    }

    return json(res, 404, { error: "not found" });
  } catch (error) {
    console.error("[provision]", error);
    return json(res, 500, { error: "Something went wrong. Please try again." });
  }
});

server.listen(PORT, HOST, () => console.log(`provision api on http://${HOST}:${PORT}`));
