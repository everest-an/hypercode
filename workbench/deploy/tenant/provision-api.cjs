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
