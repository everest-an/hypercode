/**
 * HyperCode 开通服务（S4 HTTP 层）
 *
 * 监听 172.19.0.1:9900（与租户容器同网关），供 nginx /provision/ 反代。
 *
 * 接口：
 *   POST /signup   { email, slug?, domain? }  -> 调用 provision.sh 开通租户
 *   GET  /tenants                            -> 注册表
 *   GET  /health                             -> 自检
 *
 * 鉴权：如设置 PROVISION_TOKEN，则请求需带 Authorization: Bearer <token>
 */
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs");

const PORT = Number(process.env.PROVISION_PORT || 9900);
const HOST = process.env.PROVISION_HOST || "172.19.0.1";
const TOKEN = process.env.PROVISION_TOKEN || "";
const ADMIN_TOKEN = process.env.PROVISION_ADMIN_TOKEN || "";
const SCRIPT = process.env.PROVISION_SCRIPT || "/opt/hypercode/workbench/deploy/tenant/provision.sh";
const REGISTRY = process.env.PROVISION_REGISTRY || "/srv/hypercode/tenants/registry.json";
// 防滥用：按 IP 限流 + 全局租户上限（公开接口，必须限）
const RATE_LIMIT = Number(process.env.PROVISION_RATE_LIMIT || 3);          // 每 IP 每小时
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_TENANTS = Number(process.env.PROVISION_MAX_TENANTS || 12);       // 全局上限
const rateBuckets = new Map();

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

function slugify(input) {
  return String(input || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28);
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

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/tenants") {
      if (!ADMIN_TOKEN) return json(res, 404, { error: "not found" });
      const auth = String(req.headers.authorization || "");
      if (auth !== `Bearer ${ADMIN_TOKEN}`) return json(res, 401, { error: "unauthorized" });
      try {
        return json(res, 200, JSON.parse(fs.readFileSync(REGISTRY, "utf8")));
      } catch {
        return json(res, 200, {});
      }
    }

    if (req.method === "POST" && url.pathname === "/signup") {
      // ---- 防滥用 ----
      const ip =
        String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
        req.socket.remoteAddress ||
        "unknown";
      const now = Date.now();
      const bucket = rateBuckets.get(ip);
      if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
        rateBuckets.set(ip, { start: now, count: 1 });
      } else if (bucket.count >= RATE_LIMIT) {
        return json(res, 429, { error: "Too many workspaces from this network. Try again later." });
      } else {
        bucket.count += 1;
      }
      let existing = {};
      try {
        existing = JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
      } catch {
        existing = {};
      }
      if (Object.keys(existing).length >= MAX_TENANTS) {
        return json(res, 503, { error: "Workspace limit reached. Please contact support." });
      }

      const body = await readBody(req);
      const email = String(body.email || "").trim();
      let requested = body.slug || (email ? email.split("@")[0] : "");
      let slug = slugify(requested) || "ws-" + Math.random().toString(36).slice(2, 8);
      // Public signup must never reuse an existing slug: provision.sh prints the
      // existing key on reuse, which would leak another workspace's credentials.
      if (existing[slug]) {
        const base = slug.slice(0, 18).replace(/-+$/, "") || "ws";
        do {
          slug = `${base}-${Math.random().toString(36).slice(2, 6)}`;
        } while (existing[slug]);
      }
      const domain = body.domain ? String(body.domain).trim() : "";
      if (!slug || slug.length < 2) return json(res, 400, { error: "invalid slug" });

      const args = [SCRIPT, slug];
      if (domain) args.push("--domain", domain);

      const child = spawn("bash", args, { env: process.env });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (err += d.toString()));
      const code = await new Promise((resolve) => child.on("close", resolve));

      if (code !== 0) {
        return json(res, 500, { error: "provision failed", detail: (err || out).slice(-2000) });
      }
      const keyMatch = out.match(/ACCESS_KEY=([a-f0-9]{32,})/);
      if (email) {
        try {
          const registry = JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
          if (registry[slug]) {
            registry[slug].email = email;
            fs.writeFileSync(REGISTRY, JSON.stringify(registry, null, 2));
          }
        } catch {
          // the tenant is already provisioned; recovery metadata is best-effort
        }
      }
      return json(res, 200, {
        ok: true,
        slug,
        domain: domain || null,
        accessKey: keyMatch ? keyMatch[1] : null,
      });
    }

    return json(res, 404, { error: "not found" });
  } catch (error) {
    return json(res, 500, { error: String(error && error.message ? error.message : error) });
  }
});

server.listen(PORT, HOST, () => console.log(`provision api on http://${HOST}:${PORT}`));
