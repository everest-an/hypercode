#!/usr/bin/env node
// HyperCode 命令行：一条命令拉起 AG-UI shim + 本地 API（可选 web）。
// 只做编排，不改运行时行为；所有判据仍由 apps/server 自己的 config.ts 把关。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const cmd = args[0] ?? "start";

const SHIM_DIR = process.env.HYPERCODE_SHIM_DIR ?? resolve(ROOT, "../hc-agui");
const WEB = args.includes("--web");
const AUTO = args.includes("--auto") || process.env.HC_AUTO === "1";
const NO_SHIM = args.includes("--no-shim");

function envFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

// .env 必须盖过 .env.example：反过来会被模板里的示例端口（8787，本机已被占用）顶掉
const dotenv = { ...envFile(join(ROOT, ".env.example")), ...envFile(join(ROOT, ".env")) };
const env = (k) => process.env[k] ?? dotenv[k] ?? "";
const SHIM_PORT = Number(env("SHIM_PORT") || 8791);
const API_PORT = Number(env("API_PORT") || env("PORT") || 8787);
const MODEL = env("HC_MODEL") || "deepseek/deepseek-flash";
// 引擎默认就在旁边的 hypercode 仓里；不让用户每次手搓 HC_ENGINE_CMD
const ENGINE =
  env("HC_ENGINE_CMD") ||
  `bun --conditions=browser ${resolve(ROOT, "../hypercode/packages/opencode/src/index.ts")} run -m ${MODEL}`;
const HC_DIR = env("HC_DIR") || process.cwd();
const children = [];

function run(label, file, argv, opts = {}) {
  const child = spawn(file, argv, {
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
    stdio: "inherit",
  });
  child.on("exit", (code) => {
    console.log(`[hypercode] ${label} 退出 code=${code}`);
    for (const c of children) if (c !== child) c.kill("SIGTERM");
    process.exit(code ?? 0);
  });
  children.push(child);
  console.log(`[hypercode] 启动 ${label}: ${file} ${argv.join(" ")}`);
  return child;
}

async function doctor() {
  let health = "未监听（正常，start 后才有）";
  try {
    const r = await fetch(`http://127.0.0.1:${API_PORT}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    health = `已在监听 HTTP ${r.status}`;
  } catch {}
  const checks = [
    ["API 端口", health],
    [
      "CPK_INTELLIGENCE_API_KEY",
      env("CPK_INTELLIGENCE_API_KEY")
        ? "已设置 → 线程走 CopilotKit 云（持久化/回放/跨设备）"
        : "未设置 → 自动 HYPERCODE_THREADS=local：全本机，重启后会话历史不保留（任务/审批/产物仍在本地库）",
    ],
    ["AGENT_BACKEND", env("AGENT_BACKEND") || "未设 → 默认 sample/model；接 hypercode 要 agui"],
    [
      "shim 目录",
      existsSync(join(SHIM_DIR, "shim.ts")) ? SHIM_DIR : `缺失（HYPERCODE_SHIM_DIR=${SHIM_DIR}）`,
    ],
    [
      "模型凭证 DEEPSEEK_API_KEY",
      env("DEEPSEEK_API_KEY") ? "已在环境里" : "缺失 → 引擎会回 Authorization Required",
    ],
    ["HC_ENGINE_CMD", env("HC_ENGINE_CMD") || "未设 → shim 会报引擎未配置"],
  ];
  for (const [k, v] of checks) console.log(`  ${String(k).padEnd(30)} ${v}`);
  process.exit(existsSync(join(SHIM_DIR, "shim.ts")) ? 0 : 1);
}

function desktopDataDir() {
  const home = homedir();
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "HyperCode Workbench");
  if (process.platform === "darwin")
    return join(home, "Library", "Application Support", "HyperCode Workbench");
  return join(process.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "hypercode-workbench");
}

function freePort(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port, "127.0.0.1");
  });
}

async function pickPort(start) {
  for (let port = start; port < start + 20; port += 1) {
    if (await freePort(port)) return port;
  }
  throw new Error(`No free local port in ${start}-${start + 19}`);
}

function openBrowser(url) {
  const [file, argv] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const child = spawn(file, argv, { stdio: "ignore", detached: true });
  child.unref();
}

async function waitForHealth(port, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function desktop() {
  const dataDir = desktopDataDir();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const stateFile = join(dataDir, "desktop.json");
  let state = {};
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {}
  if (!state.accessKey || state.accessKey.length < 24)
    state.accessKey = randomBytes(32).toString("base64url");
  if (!state.encryptionKey) state.encryptionKey = randomBytes(32).toString("base64");

  const webDir = [join(ROOT, "apps/mobile/dist/web"), join(ROOT, "apps/mobile/dist")].find(
    (candidate) => existsSync(join(candidate, "index.html")),
  );
  if (!webDir) {
    console.error("[hypercode] Missing web build. Run: pnpm build:web");
    process.exit(1);
  }

  // Keep the port stable: localStorage/IndexedDB are scoped by origin, so a
  // new port would look like a brand-new install and lose the local cache.
  const preferred = Number(env("DESKTOP_PORT") || state.port || 8787);
  const port = (await freePort(preferred)) ? preferred : await pickPort(8787);
  state.port = port;
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  const launchToken = randomBytes(32).toString("hex");
  const built = join(ROOT, "dist/apps/server/src/index.js");
  const useBuilt = existsSync(built);
  const serverEnv = {
    WORKSPACE_MODE: "live",
    HOST: "127.0.0.1",
    PORT: String(port),
    PUBLIC_API_URL: `http://127.0.0.1:${port}`,
    DATA_DIR: dataDir,
    HYPERCODE_ACCESS_KEY: state.accessKey,
    TOKEN_ENCRYPTION_KEY: state.encryptionKey,
    HYPERCODE_THREADS: "local",
    HYPERCODE_WEB_DIR: webDir,
    HYPERCODE_DESKTOP_TOKEN: launchToken,
    AGENT_BACKEND: env("AGENT_BACKEND") || "model",
    TASK_WORKER_ENABLED: env("TASK_WORKER_ENABLED") || "true",
    COMPUTER_ENABLED: env("COMPUTER_ENABLED") || "false",
    ...(env("MODEL") ? { MODEL: env("MODEL") } : {}),
    ...(env("OPENAI_API_KEY") ? { OPENAI_API_KEY: env("OPENAI_API_KEY") } : {}),
    ...(env("OPENAI_BASE_URL") ? { OPENAI_BASE_URL: env("OPENAI_BASE_URL") } : {}),
    ...(env("LLM_UPSTREAM_BASE_URL") ? { LLM_UPSTREAM_BASE_URL: env("LLM_UPSTREAM_BASE_URL") } : {}),
    ...(env("LLM_UPSTREAM_API_KEY") ? { LLM_UPSTREAM_API_KEY: env("LLM_UPSTREAM_API_KEY") } : {}),
  };
  run(
    "desktop",
    useBuilt ? process.execPath : "pnpm",
    useBuilt
      ? [built]
      : ["exec", "tsx", "apps/server/src/index.ts"],
    { env: serverEnv },
  );
  if (!(await waitForHealth(port))) {
    console.error(`[hypercode] Desktop server did not become ready on port ${port}`);
    process.exit(1);
  }
  if (!env("OPENAI_API_KEY") && !env("LLM_UPSTREAM_API_KEY"))
    console.log(
      "[hypercode] No model key found. Set OPENAI_API_KEY (or LLM_UPSTREAM_API_KEY) in .env to chat.",
    );
  const url = `http://127.0.0.1:${port}/desktop?token=${launchToken}`;
  console.log(`[hypercode] Desktop workspace ${url}`);
  console.log(`[hypercode] Data stays in ${dataDir}`);
  if (process.env.HC_DESKTOP_NO_OPEN !== "1") openBrowser(url);
}

if (cmd === "doctor") await doctor();
if (cmd === "desktop") await desktop();

if (cmd === "start") {
  // 大脑由 .env 的 AGENT_BACKEND 决定：agui=外部 hypercode，model=OpenMuse 内建 agent（带 browse_web 等工具）
  const backend = env("AGENT_BACKEND") || "agui";
  if (!NO_SHIM && backend === "agui") {
    if (!existsSync(join(SHIM_DIR, "shim.ts"))) {
      console.error(
        `[hypercode] 找不到 shim：${SHIM_DIR}/shim.ts（用 HYPERCODE_SHIM_DIR 指，或加 --no-shim 只起 API）`,
      );
      process.exit(1);
    }
    run("shim", "bun", ["shim.ts"], {
      cwd: SHIM_DIR,
      env: {
        PORT: String(SHIM_PORT),
        HC_ENGINE_CMD: ENGINE,
        HC_DIR,
        HC_AUTO: AUTO ? "1" : "",
      },
    });
  }

  const apiEnv = {
    PORT: String(API_PORT),
    AGENT_BACKEND: backend,
    ...(backend === "agui"
      ? { AGENT_URL: env("AGENT_URL") || `http://127.0.0.1:${SHIM_PORT}/run` }
      : {}),
    ...(env("AGENT_TOKEN") ? { AGENT_TOKEN: env("AGENT_TOKEN") } : {}),
    // 没有云 key 就明确走本地线程模式，而不是让 config.ts 抛
    ...(env("CPK_INTELLIGENCE_API_KEY") ? {} : { HYPERCODE_THREADS: "local" }),
  };
  console.log(
    `[hypercode] 线程模式：${apiEnv.HYPERCODE_THREADS === "local" ? "local（无云依赖，重启丢会话历史）" : "cloud（CopilotKit Intelligence）"}`,
  );
  run("api", "pnpm", ["exec", "tsx", "apps/server/src/index.ts"], { env: apiEnv });
  if (WEB)
    run("web", "pnpm", ["dev:web"], {
      env: { EXPO_PUBLIC_API_URL: `http://localhost:${API_PORT}` },
    });
  console.log(
    `[hypercode] API http://127.0.0.1:${API_PORT}  大脑=${backend}` +
      (apiEnv.AGENT_URL ? `  agent→ ${apiEnv.AGENT_URL}` : `  模型=${env("MODEL") || "未设"}`),
  );
  process.on("SIGINT", () => {
    for (const c of children) c.kill("SIGTERM");
  });
}

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(`用法：hypercode [start|doctor|desktop] [--web] [--no-shim] [--auto]
  start    拉起 AG-UI shim + 本地 API（--web 同时起 Expo web）
  desktop  桌面本地运行：本地库/文件/agent + 内置 web，自动打开（先 pnpm build:web）
  doctor   检查起得来不起：Intelligence key、shim 目录、模型凭证
环境变量：HYPERCODE_SHIM_DIR SHIM_PORT PORT AGENT_TOKEN HC_ENGINE_CMD DEEPSEEK_API_KEY
          DESKTOP_PORT MODEL OPENAI_API_KEY OPENAI_BASE_URL`);
}
