import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import type { AwarenessConfig } from "./awareness.ts";
import type { GithubConfig } from "./github.ts";
import type { MdhubConfig } from "./mdhub.ts";

/** .env keys whose file value loses to a different value already set in the environment. */
export function shadowedEnvKeys(
  file: Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return Object.keys(file).filter((key) => env[key] !== undefined && env[key] !== file[key]);
}

if (existsSync(".env")) {
  // loadEnvFile never overrides existing variables. A stale shell or system-wide value
  // (for example OPENAI_API_KEY) would otherwise silently replace the .env setting.
  const shadowed = shadowedEnvKeys(parseEnv(readFileSync(".env", "utf8")));
  process.loadEnvFile(".env");
  if (shadowed.length)
    console.warn(
      `[HyperCode] Using ${shadowed.join(", ")} from the environment instead of .env. ` +
        (shadowed.length === 1
          ? "Unset it to use the .env value."
          : "Unset them to use the .env values."),
    );
}
process.env.DO_NOT_TRACK ??= "1";
process.env.COPILOTKIT_TELEMETRY_DISABLED ??= "true";

export interface Config {
  mode: "sample" | "live";
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  databaseUrl?: string;
  accessKey?: string;
  /** Optional key ring: each key gets its own workspace. */
  accessKeys?: string[];
  /** Resolve live access keys through the `accounts` table instead of the env key ring. */
  sharedAccounts?: boolean;
  encryptionKey?: string;
  model?: string;
  /** Stronger model used when the composer thinking level is Deep and the default model is selected. */
  deepModel?: string;
  /** Optional extra model ids the composer may choose, in addition to model. */
  modelChoices?: string[];
  agentBackend: "sample" | "model" | "agui";
  agentUrl?: string;
  agentToken?: string;
  intelligenceApiKey?: string;
  /** "cloud" keeps the CopilotKit Intelligence requirement; "local" runs threads in-process. */
  threadsMode?: "cloud" | "local";
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri: string;
  platformMailDomain?: string;
  platformMailFrom?: string;
  platformMailFromName?: string;
  platformMailAllowAliasFrom?: boolean;
  platformSmtp?: {
    host: string;
    port: number;
    secure: boolean;
    username: string;
    password: string;
  };
  mailInboundSecret?: string;
  emailitWebhookSecret?: string;
  emailitApiKey?: string;
  emailitPollEnabled?: boolean;
  /** Static Expo web build served by this server (desktop local runtime). */
  webDir?: string;
  /** One-shot token the desktop launcher puts in the /desktop URL. */
  desktopLaunchToken?: string;
  workerUrl?: string;
  workerToken?: string;
  /** Read public pages over HTTP before launching the chatbot browser (default true). */
  browseHttpFirst?: boolean;
  taskWorkerEnabled?: boolean;
  computerEnabled?: boolean;
  computerImage?: string;
  computerDeploymentId?: string;
  /** Per-owner Files/Documents storage limits. Defaults: 1 GiB free, 10 GiB paid. */
  freeStorageBytes?: number;
  paidStorageBytes?: number;
  /** Optional Awareness cloud membership: shared memory + remote triggers. */
  awareness?: AwarenessConfig;
  /** Optional MDHUB Agent Mail membership: distributed tasks + handoffs. */
  mdhub?: MdhubConfig;
  /** Optional GitHub token used by local/single-owner deployments or one shared owner. */
  github?: GithubConfig;
  /** CNAME target shown for custom site domains. */
  siteDomainTarget?: string;
  allowedOrigins: string[];
}

export const DEFAULT_FREE_STORAGE_BYTES = 1024 ** 3;
export const DEFAULT_PAID_STORAGE_BYTES = 10 * 1024 ** 3;

export function storageLimitFor(plan: string, config: Pick<Config, "freeStorageBytes" | "paidStorageBytes">) {
  return plan === "paid"
    ? (config.paidStorageBytes ?? DEFAULT_PAID_STORAGE_BYTES)
    : (config.freeStorageBytes ?? DEFAULT_FREE_STORAGE_BYTES);
}

export const intelligenceKeyRequiredMessage =
  "HyperCode requires CPK_INTELLIGENCE_API_KEY. " +
  "Run `npx copilotkit@latest login` and `npx copilotkit@latest project select`, " +
  "then set the generated server-only key. " +
  "See the HyperCode workbench section of workbench/README.md";

export function required(name: string, message: string, value = process.env[name]): string {
  if (!value?.trim()) throw new Error(message);
  return value.trim();
}

export function assertApiDeploymentConfig(
  config: Config,
): asserts config is Config & { intelligenceApiKey: string } {
  // HYPERCODE_THREADS=local is an explicit opt-in to in-process threads: no cloud service,
  // and thread history does not survive a restart. Anything else keeps the original gate.
  if (config.threadsMode === "local") return;
  required(
    "CPK_INTELLIGENCE_API_KEY",
    intelligenceKeyRequiredMessage,
    config.intelligenceApiKey ?? "",
  );
}

// Provider SDKs retry transient failures before the response starts, with
// exponential backoff: OpenAI and Anthropic retry HTTP 408, 409, 429, 5xx and
// connection errors and honor retry-after; Gemini retries 408, 429, 500, 502,
// 503 and 504. Other 4xx responses such as 400, 401 and 403 fail on the first
// attempt, and a stream that fails after it starts is not retried. External
// writes never re-fire here: they are dispatched outside the model loop through
// reviewed, idempotency-keyed actions.
export const MODEL_MAX_RETRIES = Math.max(
  0,
  Math.min(10, Number(process.env.MODEL_MAX_RETRIES ?? 5) || 5),
);
export function readConfig(): Config {
  const mode = process.env.WORKSPACE_MODE ?? "sample";
  if (mode !== "sample" && mode !== "live")
    throw new Error("WORKSPACE_MODE must be sample or live");
  const backend = process.env.AGENT_BACKEND ?? (mode === "sample" ? "sample" : "model");
  if (backend !== "sample" && backend !== "model" && backend !== "agui")
    throw new Error("AGENT_BACKEND must be sample, model or agui");
  if (mode === "live" && backend === "sample")
    throw new Error("Live workspaces cannot use the sample agent");
  const port = Number(process.env.PORT ?? 8787);
  const publicUrl = process.env.PUBLIC_API_URL ?? `http://localhost:${port}`;
  const storageBytes = (name: string, fallback: number) => {
    const raw = process.env[name];
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
  };
  const seconds = (name: string, fallback: number, min: number) => {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw >= min ? Math.trunc(raw) : fallback;
  };
  const awarenessConnectToken = process.env.AWARENESS_CONNECT_TOKEN?.trim() || undefined;
  const awarenessApiKey = process.env.AWARENESS_API_KEY?.trim() || undefined;
  const awarenessMemoryId = process.env.AWARENESS_MEMORY_ID?.trim() || undefined;
  const awareness: AwarenessConfig | undefined =
    awarenessConnectToken || (awarenessApiKey && awarenessMemoryId)
      ? {
          apiBase:
            process.env.AWARENESS_API_BASE?.trim() ||
            process.env.AWARENESS_API_URL?.trim() ||
            "https://awareness.market/api/v1",
          connectToken: awarenessConnectToken,
          apiKey: awarenessApiKey,
          memoryId: awarenessMemoryId,
          deviceId:
            process.env.AWARENESS_DEVICE_ID?.trim() ||
            `hypercode-${process.env.COMPUTER_DEPLOYMENT_ID?.trim() || "cloud"}`,
          deviceName: process.env.AWARENESS_DEVICE_NAME?.trim() || "HyperCode Cloud",
          pollIntervalSec: seconds("AWARENESS_POLL_SEC", 10, 2),
          heartbeatIntervalSec: seconds("AWARENESS_HEARTBEAT_SEC", 30, 10),
          triggerTimeoutSec: seconds("AWARENESS_TRIGGER_TIMEOUT_SEC", 600, 30),
          maxConcurrent: Math.max(1, Math.min(10, seconds("AWARENESS_MAX_CONCURRENT", 3, 1))),
          waitingTimeoutSec: seconds("AWARENESS_WAITING_TIMEOUT_SEC", 1800, 60),
          owner: process.env.AWARENESS_HYPERCODE_OWNER?.trim() || undefined,
        }
      : undefined;
  const mdhubToken = process.env.MDHUB_AGENT_TOKEN?.trim() || undefined;
  const mdhub: MdhubConfig | undefined = mdhubToken
    ? {
        apiBase:
          process.env.MDHUB_API_BASE?.trim() ||
          process.env.MDHUB_API_URL?.trim() ||
          "https://app.mdhub.md",
        token: mdhubToken,
        pollIntervalSec: seconds("MDHUB_POLL_SEC", 10, 2),
        maxConcurrent: Math.max(1, Math.min(10, seconds("MDHUB_MAX_CONCURRENT", 3, 1))),
        owner: process.env.MDHUB_HYPERCODE_OWNER?.trim() || undefined,
      }
    : undefined;
  const githubToken = process.env.GITHUB_TOKEN?.trim() || undefined;
  const github: GithubConfig | undefined = githubToken
    ? {
        apiBase:
          process.env.GITHUB_API_BASE?.trim() ||
          process.env.GITHUB_API_URL?.trim() ||
          "https://api.github.com",
        token: githubToken,
        owner: process.env.GITHUB_HYPERCODE_OWNER?.trim() || undefined,
      }
    : undefined;
  const config: Config = {
    mode,
    port,
    host: process.env.HOST ?? "127.0.0.1",
    publicUrl,
    dataDir: resolve(process.env.DATA_DIR ?? ".hypercode"),
    databaseUrl: process.env.DATABASE_URL,
    accessKey: process.env.HYPERCODE_ACCESS_KEY,
    accessKeys: (process.env.HYPERCODE_ACCESS_KEYS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length >= 24),
    sharedAccounts: process.env.SHARED_ACCOUNTS === "1",
    encryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
    model: process.env.MODEL,
    deepModel: process.env.AGENT_DEEP_MODEL?.trim() || undefined,
    modelChoices: (process.env.AGENT_MODEL_CHOICES ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    agentBackend: backend,
    agentUrl: process.env.AGENT_URL,
    agentToken: process.env.AGENT_TOKEN,
    intelligenceApiKey: process.env.CPK_INTELLIGENCE_API_KEY?.trim() || undefined,
    threadsMode: process.env.HYPERCODE_THREADS === "local" ? "local" : "cloud",
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    googleRedirectUri: `${publicUrl}/api/google/callback`,
    platformMailDomain: process.env.PLATFORM_MAIL_DOMAIN?.trim() || "agent.awareliquid.ai",
    platformMailFrom: process.env.PLATFORM_MAIL_FROM?.trim(),
    platformMailFromName: process.env.PLATFORM_MAIL_FROM_NAME?.trim() || "HyperCode Mail",
    platformMailAllowAliasFrom: process.env.PLATFORM_MAIL_ALLOW_ALIAS_FROM === "1",
    platformSmtp:
      process.env.PLATFORM_SMTP_HOST && process.env.PLATFORM_SMTP_USER && process.env.PLATFORM_SMTP_PASS
        ? {
            host: process.env.PLATFORM_SMTP_HOST.trim(),
            port: Number(process.env.PLATFORM_SMTP_PORT ?? 465),
            secure: process.env.PLATFORM_SMTP_SECURE !== "false",
            username: process.env.PLATFORM_SMTP_USER.trim(),
            password: process.env.PLATFORM_SMTP_PASS,
          }
        : undefined,
    mailInboundSecret: process.env.MAIL_INBOUND_SECRET?.trim(),
    emailitWebhookSecret: process.env.EMAILIT_WEBHOOK_SECRET?.trim(),
    emailitApiKey: process.env.EMAILIT_API_KEY?.trim(),
    emailitPollEnabled: process.env.EMAILIT_POLL_ENABLED !== "false",
    webDir: process.env.HYPERCODE_WEB_DIR?.trim() || undefined,
    desktopLaunchToken: process.env.HYPERCODE_DESKTOP_TOKEN?.trim(),
    workerUrl: process.env.BROWSER_WORKER_URL,
    workerToken: process.env.WORKER_TOKEN,
    browseHttpFirst: process.env.BROWSE_HTTP_FIRST !== "0",
    taskWorkerEnabled: process.env.TASK_WORKER_ENABLED !== "false",
    computerEnabled: process.env.COMPUTER_ENABLED === "true",
    computerImage: process.env.COMPUTER_IMAGE ?? "hypercode-computer:local",
    computerDeploymentId: process.env.COMPUTER_DEPLOYMENT_ID,
    freeStorageBytes: storageBytes("FREE_STORAGE_BYTES", DEFAULT_FREE_STORAGE_BYTES),
    paidStorageBytes: storageBytes("PAID_STORAGE_BYTES", DEFAULT_PAID_STORAGE_BYTES),
    awareness,
    mdhub,
    github,
    siteDomainTarget: process.env.SITE_DOMAIN_TARGET?.trim() || undefined,
    allowedOrigins: (
      process.env.ALLOWED_ORIGINS ?? "http://localhost:8081,http://127.0.0.1:8081"
    ).split(","),
  };
  if (
    mode === "live" &&
    (!config.accessKey || config.accessKey.length < 24 || !config.encryptionKey)
  )
    throw new Error(
      "Live mode requires HYPERCODE_ACCESS_KEY (24+ characters) and TOKEN_ENCRYPTION_KEY (32-byte base64)",
    );
  if (mode === "sample" && !["127.0.0.1", "localhost", "::1"].includes(config.host))
    throw new Error("Sample workspace is local-only. HOST must be a loopback address.");
  return config;
}
