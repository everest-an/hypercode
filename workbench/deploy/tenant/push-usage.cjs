#!/usr/bin/env node
/**
 * 月度用量推送（HyperCode -> trust3）
 *
 * 为什么需要：HyperCode 自己按 model_calls 计量，trust3 负责收款与倍率；
 * 两边必须用同一份用量对账，所以每月把聚合结果推给 trust3，幂等且可重放。
 *
 * 用法：
 *   node push-usage.cjs --dry-run          # 只打印，不发送
 *   node push-usage.cjs                    # 推送（需要 TRUST3_USAGE_URL / TRUST3_API_KEY）
 *   node push-usage.cjs --period 2026-11   # 指定账期（默认当前月）
 *
 * 环境：
 *   TRUST3_USAGE_URL   例如 https://api.trust3.pro/api/v1/usage/report
 *   TRUST3_API_KEY     服务端 key
 *   TENANTS_DIR        默认 /srv/hypercode/tenants
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const periodArg = (() => {
  const i = args.indexOf("--period");
  return i >= 0 ? args[i + 1] : null;
})();

const TENANTS_DIR = process.env.TENANTS_DIR || "/srv/hypercode/tenants";
const now = new Date();
const period = periodArg || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
const [year, month] = period.split("-").map(Number);
const start = new Date(Date.UTC(year, month - 1, 1)).toISOString();
const end = new Date(Date.UTC(year, month, 1)).toISOString();

function psql(container, sql) {
  return execFileSync(
    "docker",
    ["exec", container, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -t -A -F '|' -c "${sql}"`],
    { encoding: "utf8" },
  ).trim();
}

function tenants() {
  return fs
    .readdirSync(TENANTS_DIR)
    .filter((f) => f.endsWith(".env"))
    .map((f) => f.replace(/\.env$/, ""))
    .filter((slug) => /^[a-z0-9][a-z0-9-]*$/.test(slug));
}

async function main() {
  const rows = [];
  for (const slug of tenants()) {
    const container = `hc-${slug}-postgres-1`;
    try {
      const out = psql(
        container,
        `SELECT COUNT(*)||'|'||COALESCE(SUM(prompt_tokens),0)||'|'||COALESCE(SUM(completion_tokens),0)||'|'||COALESCE(SUM(cost_cny),0) FROM model_calls WHERE created_at >= '${start}' AND created_at < '${end}'`,
      );
      const [requests, promptTokens, completionTokens, costCny] = out.split("|");
      rows.push({
        tenant: slug,
        period,
        requests: Number(requests || 0),
        promptTokens: Number(promptTokens || 0),
        completionTokens: Number(completionTokens || 0),
        costCny: Number(costCny || 0),
      });
    } catch (error) {
      rows.push({ tenant: slug, period, error: String(error.message || error).slice(0, 120) });
    }
  }

  const payload = { period, generatedAt: new Date().toISOString(), tenants: rows };
  console.log(JSON.stringify(payload, null, 2));

  if (dryRun) {
    console.log("\n[dry-run] 未发送。设置 TRUST3_USAGE_URL / TRUST3_API_KEY 并去掉 --dry-run 即可推送。");
    return;
  }

  const url = process.env.TRUST3_USAGE_URL;
  const key = process.env.TRUST3_API_KEY;
  if (!url || !key) {
    console.error("缺少 TRUST3_USAGE_URL 或 TRUST3_API_KEY");
    process.exit(2);
  }
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  console.log(`\n[push] ${response.status} ${text.slice(0, 300)}`);
  if (!response.ok) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
