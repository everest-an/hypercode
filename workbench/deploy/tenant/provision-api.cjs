/**
 * HyperCode 开通服务（S4 HTTP 层）
 *
 * 监听 172.19.0.1:9900（与租户容器同网关），供 nginx /provision/ 反代。
 *
 * 接口：
 *   POST /signup   { email, password }  -> 创建账户 + 开通租户
 *   POST /login    { email, password }  -> 验证密码，返回该账户的 workspace
 *   GET  /tenants                       -> 注册表（仅 admin token）
 *   GET  /health                        -> 自检
 */
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");

const PORT = Number(process.env.PROVISION_PORT || 9900);
const HOST = process.env.PROVISION_HOST || "172.19.0.1";
const TOKEN = process.env.PROVISION_TOKEN || "";
const ADMIN_TOKEN = process.env.PROVISION_ADMIN_TOKEN || "";
const SCRIPT = process.env.PROVISION_SCRIPT || "/opt/hypercode/workbench/deploy/tenant/provision.sh";
const REGISTRY = process.env.PROVISION_REGISTRY || "/srv/hypercode/tenants/registry.json";
const USERS = process.env.PROVISION_USERS || "/srv/hypercode/tenants/users.json";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
const SHARED_SIGNUP = process.env.SHARED_SIGNUP === "1";
const SHARED_RUNTIME_URL = (process.env.SHARED_RUNTIME_URL || "").replace(/\/+$/, "");
const SHARED_ADMIN_URL =
  process.env.SHARED_ADMIN_URL || "http://172.19.0.1:18100/api/admin/accounts";
// 防滥用：按 IP 限流 + 全局租户上限（公开接口，必须限）
const RATE_LIMIT = Number(process.env.PROVISION_RATE_LIMIT || 3);          // 每 IP 每小时
const RATE_WINDOW_MS = 60 * 60 * 1000;
const LOGIN_LIMIT = Number(process.env.PROVISION_LOGIN_LIMIT || 10);       // 每 IP 每 15 分钟
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_TENANTS = Number(process.env.PROVISION_MAX_TENANTS || 12);       // 全局上限
const rateBuckets = new Map();
const loginBuckets = new Map();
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

function readUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS, "utf8"));
  } catch {
    return {};
  }
}

function writeUsers(users) {
  fs.writeFileSync(USERS, JSON.stringify(users, null, 2));
  try {
    fs.chmodSync(USERS, 0o600);
  } catch {
    // best effort; the tenant directory is already root-only
  }
}

function sameHash(a, b) {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function allow(buckets, ip, limit, windowMs) {
  const now = Date.now();
  const bucket = buckets.get(ip);
  if (!bucket || now - bucket.start > windowMs) {
    buckets.set(ip, { start: now, count: 1 });
    return true;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
}

function remoteIp(req) {
  return (
    String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket.remoteAddress ||
    "unknown"
  );
}

function readRegistry() {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
  } catch {
    return {};
  }
}

function writeRegistry(registry) {
  fs.writeFileSync(REGISTRY, JSON.stringify(registry, null, 2));
  try {
    fs.chmodSync(REGISTRY, 0o600);
  } catch {
    // best effort
  }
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
      const user = readUsers()[email];
      if (!user) {
        console.log(`[stripe] paid but no account for ${email || "(no email)"}`);
        return json(res, 200, { ok: true, matched: false });
      }
      const months = Math.max(1, Number(session.metadata?.months || 1));
      try {
        if (user.serverUrl && user.accessKey && user.owner) {
          const accessKeyHash = crypto.createHash("sha256").update(user.accessKey).digest("hex");
          const response = await fetch(SHARED_ADMIN_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-provision-secret": ADMIN_TOKEN,
            },
            body: JSON.stringify({
              email,
              owner: user.owner,
              accessKeyHash,
              plan: "paid",
              months,
            }),
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) {
            console.error(`[stripe] shared credit failed for ${user.owner}: ${response.status}`);
            return json(res, 500, { error: `shared credit failed: ${response.status}` });
          }
          console.log(`[stripe] credited shared ${user.owner} for ${months} month(s)`);
          return json(res, 200, { ok: true, shared: true, owner: user.owner, months });
        }
        const result = await creditTenant(user.slug, months, "stripe.checkout.completed");
        if (!result.ok) {
          console.error(`[stripe] credit failed for ${user.slug}: ${result.error}`);
          return json(res, 500, { error: result.error });
        }
        console.log(`[stripe] credited ${user.slug} for ${months} month(s)`);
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
      if (user.serverUrl && user.accessKey) {
        return json(res, 200, { ok: true, serverUrl: user.serverUrl, accessKey: user.accessKey });
      }
      const tenant = readRegistry()[user.slug];
      if (!tenant || !tenant.accessKey) {
        return json(res, 503, { error: "Your workspace is not ready yet. Try again in a moment." });
      }
      return json(res, 200, { ok: true, slug: user.slug, accessKey: tenant.accessKey });
    }

    if (req.method === "POST" && url.pathname === "/signup") {
      if (!allow(rateBuckets, ip, RATE_LIMIT, RATE_WINDOW_MS)) {
        return json(res, 429, { error: "Too many workspaces from this network. Try again later." });
      }
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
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
        return json(res, 409, { error: "An account with this email already exists. Sign in instead.", code: "EMAIL_EXISTS" });
      }
      if (pendingEmails.has(email)) {
        return json(res, 409, { error: "This account is being created. Try again in a moment.", code: "EMAIL_PENDING" });
      }
      if (SHARED_SIGNUP && SHARED_RUNTIME_URL) {
        pendingEmails.add(email);
        try {
          const accessKey = crypto.randomBytes(24).toString("hex");
          const accessKeyHash = crypto.createHash("sha256").update(accessKey).digest("hex");
          const owner = `u-${accessKeyHash.slice(0, 12)}`;
          const response = await fetch(SHARED_ADMIN_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-provision-secret": ADMIN_TOKEN,
            },
            body: JSON.stringify({ email, owner, accessKeyHash, plan: "free" }),
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) {
            console.error(`[shared] account upsert failed: ${response.status}`);
            return json(res, 500, { error: "Could not create your account. Please try again." });
          }
          const salt = crypto.randomBytes(16).toString("hex");
          const latestUsers = readUsers();
          latestUsers[email] = {
            email,
            salt,
            hash: hashPassword(password, salt),
            owner,
            serverUrl: SHARED_RUNTIME_URL,
            accessKey,
            createdAt: new Date().toISOString(),
          };
          writeUsers(latestUsers);
          return json(res, 200, { ok: true, serverUrl: SHARED_RUNTIME_URL, accessKey });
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
          return json(res, 500, { error: "The workspace was created without an access key. Please contact support." });
        }

        const salt = crypto.randomBytes(16).toString("hex");
        // Re-read before writing: two different accounts may finish provisioning
        // at the same time, and the earlier snapshot must not overwrite them.
        const latestUsers = readUsers();
        latestUsers[email] = {
          email,
          salt,
          hash: hashPassword(password, salt),
          slug,
          createdAt: new Date().toISOString(),
        };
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
    return json(res, 500, { error: String(error && error.message ? error.message : error) });
  }
});

server.listen(PORT, HOST, () => console.log(`provision api on http://${HOST}:${PORT}`));
