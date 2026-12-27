/**
 * 内部 LLM 网关（S1b）
 *
 * 目的：让 agent（CopilotKit runtime）的模型调用也进入计量体系。
 *
 * 链路：
 *   CopilotKit -> http://127.0.0.1:<port>/internal/llm/v1/chat/completions
 *              -> 本网关转发到真实上游（DeepSeek 等）
 *              -> 透传（含 SSE），同时解析 usage 写入 model_calls
 *
 * 环境变量：
 *   LLM_UPSTREAM_BASE_URL  真实上游，例如 https://api.deepseek.com/v1
 *   LLM_UPSTREAM_API_KEY   上游 key（缺省回退 OPENAI_API_KEY）
 *   LLM_DEFAULT_OWNER      usage 归属，缺省 "tenant"
 */

import { Hono } from "hono";
import { decryptSecret } from "../../../../packages/integrations/src/vault.ts";
import type { Store } from "../db.ts";
import { backgroundFailure } from "../log.ts";
import { trust3ModelGroupId } from "../trust3-catalog.ts";
import { costOf, priceOf, type ModelUsage } from "./llm.ts";

interface UsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface Upstream {
  base: string;
  key: string;
  label: "default" | "trust3-user" | "trust3-platform";
  groupId?: number | null;
}

export interface LinkedTrust3Key {
  apiKey: string;
  groupId?: number | null;
  platform?: string | null;
  expiresAt?: string | null;
}

function trust3BaseUrl() {
  return (process.env.TRUST3_UPSTREAM_BASE_URL ?? "https://api.trust3.pro/v1").replace(/\/+$/, "");
}

function upstreamConfig(provider: "default" | "trust3" = "default") {
  if (provider === "trust3") {
    return { base: trust3BaseUrl(), key: process.env.TRUST3_API_KEY ?? "" };
  }
  const base = (process.env.LLM_UPSTREAM_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/+$/, "");
  const key = process.env.LLM_UPSTREAM_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
  return { base, key };
}

/**
 * A shared account's own Trust3 key, usable while its trial/paid subscription
 * is active. Returns null for free/expired accounts or if decryption fails so
 * the caller falls back to the platform upstream.
 */
function futureOrUnset(expiresAt: string | null | undefined, now = Date.now()) {
  if (!expiresAt) return true;
  const parsed = Date.parse(expiresAt);
  return !Number.isFinite(parsed) || parsed > now;
}

export async function ownerTrust3Keys(store: Store, owner: string): Promise<LinkedTrust3Key[]> {
  if (!owner || process.env.TRUST3_USER_ROUTING === "0") return [];
  const encryptionKey = (process.env.TOKEN_ENCRYPTION_KEY ?? "").trim();
  if (!encryptionKey) return [];
  let linked: { keyCipher: string | null; keysCipher: string | null; expiresAt: string | null } | null;
  try {
    linked = await store.accountTrust3(owner);
  } catch (error) {
    backgroundFailure("trust3 route lookup failed", error);
    return [];
  }
  if (!linked) return [];
  const now = Date.now();
  if (linked.keysCipher) {
    try {
      const parsed = JSON.parse(decryptSecret(linked.keysCipher, encryptionKey)) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map((entry): LinkedTrust3Key | null => {
            if (!entry || typeof entry !== "object") return null;
            const item = entry as Record<string, unknown>;
            const apiKey = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
            if (!apiKey) return null;
            const groupId = Number(item.groupId);
            return {
              apiKey,
              groupId: Number.isInteger(groupId) && groupId > 0 ? groupId : null,
              platform: typeof item.platform === "string" ? item.platform : null,
              expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
            };
          })
          .filter((entry): entry is LinkedTrust3Key => entry !== null)
          .filter((entry) => futureOrUnset(entry.expiresAt, now));
      }
    } catch (error) {
      backgroundFailure("trust3 route key list decrypt failed", error);
    }
  }
  // Legacy single-key route: only valid while a subscription expiry is in the future.
  if (!linked.keyCipher || !linked.expiresAt || Date.parse(linked.expiresAt) <= now) return [];
  try {
    const key = decryptSecret(linked.keyCipher, encryptionKey).trim();
    return key ? [{ apiKey: key, expiresAt: linked.expiresAt }] : [];
  } catch (error) {
    backgroundFailure("trust3 route key decrypt failed", error);
    return [];
  }
}

async function routeCandidates(
  store: Store,
  provider: "default" | "trust3",
  owner: string,
  model: string,
): Promise<Upstream[]> {
  const userFirst =
    provider === "trust3" ||
    /^(1|true|yes)$/i.test((process.env.TRUST3_USER_FIRST ?? "").trim());
  const platformCandidates: Upstream[] = [];
  const platform = upstreamConfig(provider);
  if (platform.key) {
    platformCandidates.push({
      base: platform.base,
      key: platform.key,
      label: provider === "trust3" ? "trust3-platform" : "default",
    });
  }
  const userCandidates: Upstream[] = [];
  const userKeys = await ownerTrust3Keys(store, owner);
  if (userKeys.length) {
    // Default platform-first routes do not need the catalog lookup unless the
    // platform key is unavailable (avoids a cold catalog fetch on every chat).
    const targetGroup =
      userFirst || !platform.key ? await trust3ModelGroupId(model).catch(() => null) : null;
    const unique = new Map<string, LinkedTrust3Key>();
    for (const entry of userKeys) {
      const dedupeKey = `${entry.groupId ?? "none"}:${entry.apiKey}`;
      if (!unique.has(dedupeKey)) unique.set(dedupeKey, entry);
    }
    const ordered = [...unique.values()].sort((left, right) => {
      const leftMatch = targetGroup !== null && left.groupId === targetGroup ? 0 : 1;
      const rightMatch = targetGroup !== null && right.groupId === targetGroup ? 0 : 1;
      return leftMatch - rightMatch;
    });
    for (const entry of ordered) {
      userCandidates.push({
        base: trust3BaseUrl(),
        key: entry.apiKey,
        label: "trust3-user",
        groupId: entry.groupId ?? null,
      });
    }
  }
  // Default cloud chat prefers the lower-latency platform upstream; Trust3 user
  // keys remain the fallback (and the only route after the free quota is spent).
  // Set TRUST3_USER_FIRST=1 to restore Trust3-first ordering for either provider.
  return userFirst
    ? [...userCandidates, ...platformCandidates]
    : [...platformCandidates, ...userCandidates];
}

function toUsage(raw: UsageShape | undefined): ModelUsage {
  const promptTokens = Number(raw?.prompt_tokens ?? 0);
  const completionTokens = Number(raw?.completion_tokens ?? 0);
  const reasoningTokens = Number(raw?.completion_tokens_details?.reasoning_tokens ?? 0);
  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    totalTokens: Number(raw?.total_tokens ?? promptTokens + completionTokens),
  };
}

/** 从 SSE 缓冲区中找出最后一次出现的 usage */
function usageFromSse(buffer: string): UsageShape | undefined {
  let found: UsageShape | undefined;
  for (const line of buffer.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as { usage?: UsageShape };
      if (parsed.usage && typeof parsed.usage.prompt_tokens === "number") found = parsed.usage;
    } catch {
      /* 分片 JSON 跳过 */
    }
  }
  return found;
}

function monthStart(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function llmProxyRoutes(
  store: Store,
  options: { provider?: "default" | "trust3" } = {},
): Hono {
  const app = new Hono();
  const provider = options.provider ?? "default";

  app.use("*", async (c, next) => {
    const expected = (process.env.INTERNAL_LLM_TOKEN ?? process.env.TOKEN_ENCRYPTION_KEY ?? "").trim();
    if (!expected || c.req.header("x-hypercode-internal") !== expected)
      return c.json({ error: { message: "unauthorized" } }, 401);
    await next();
  });

  app.post("/chat/completions", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: { message: "invalid json body" } }, 400);
    }

    const owner = (c.req.header("x-hypercode-owner") ?? process.env.LLM_DEFAULT_OWNER ?? "tenant").trim();
    const model = String(body.model ?? "unknown");
    const streaming = body.stream === true;
    if (streaming) {
      const opts = (body.stream_options as Record<string, unknown> | undefined) ?? {};
      body.stream_options = { ...opts, include_usage: true };
    }

    const candidates = await routeCandidates(store, provider, owner, model);
    if (!candidates.length) return c.json({ error: { message: "upstream api key missing" } }, 500);

    // 额度只约束平台通道；客户用自己的 Trust3 余额/订阅 key 时，由 Trust3 实时校验余额并计费。
    const quota = await store.quotaStatus(owner, monthStart());
    const routedCandidates = quota.exceeded
      ? candidates.filter((candidate) => candidate.label === "trust3-user")
      : candidates;
    if (!routedCandidates.length) {
      return c.json(
        {
          error: {
            code: "QUOTA_EXCEEDED",
            message:
              quota.reason === "tokens"
                ? `本月 token 额度已用完（${quota.usedTokens}/${quota.limitTokens}）`
                : `本月次数额度已用完（${quota.usedRequests}/${quota.limitRequests}）`,
            plan: quota.plan,
            usedRequests: quota.usedRequests,
            limitRequests: quota.limitRequests,
            usedTokens: quota.usedTokens,
            limitTokens: quota.limitTokens,
            upgradeUrl: process.env.UPGRADE_URL ?? "",
          },
        },
        402,
      );
    }

    const started = Date.now();
    const bodyText = JSON.stringify(body);
    let upstream: Response | undefined;
    let usedRoute: Upstream | undefined;
    let lastFailure: { status: number; text: string; contentType: string } | undefined;
    for (let index = 0; index < routedCandidates.length; index += 1) {
      const candidate = routedCandidates[index];
      const upstreamUrl = `${candidate.base}/chat/completions`;
      if (upstreamUrl.includes("/internal/llm/")) {
        return c.json({ error: { message: "upstream points to itself (loop)" } }, 500);
      }
      try {
        const response = await fetch(upstreamUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${candidate.key}`,
          },
          body: bodyText,
        });
        if (response.ok) {
          upstream = response;
          usedRoute = candidate;
          break;
        }
        lastFailure = {
          status: response.status,
          text: await response.text().catch(() => ""),
          contentType: response.headers.get("content-type") ?? "application/json",
        };
        if (index < routedCandidates.length - 1) {
          console.warn(
            `[llm-proxy] route ${candidate.label} returned ${response.status}; falling back for owner=${owner}`,
          );
        }
      } catch (error) {
        lastFailure = {
          status: 502,
          text: JSON.stringify({ error: { message: "upstream request failed" } }),
          contentType: "application/json",
        };
        backgroundFailure("llm-proxy upstream failed", error);
        if (index < routedCandidates.length - 1) {
          console.warn(`[llm-proxy] route ${candidate.label} failed; falling back for owner=${owner}`);
        }
      }
    }
    if (!upstream) {
      return new Response(
        lastFailure?.text || JSON.stringify({ error: { message: "upstream request failed" } }),
        {
          status: lastFailure?.status ?? 502,
          headers: { "Content-Type": lastFailure?.contentType ?? "application/json" },
        },
      );
    }
    const activeUpstream = upstream;
    const routeLabel = usedRoute?.label ?? "unknown";

    const record = async (usage: ModelUsage, ttftMs?: number) => {
      if (usage.promptTokens === 0 && usage.completionTokens === 0) return;
      try {
        await store.recordModelCall({
          owner,
          model,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          reasoningTokens: usage.reasoningTokens,
          costCny: costOf(model, usage),
        });
        const totalMs = Date.now() - started;
        console.log(
          `[metering] model=${model} owner=${owner} route=${routeLabel} in=${usage.promptTokens} out=${usage.completionTokens} cost=${costOf(
            model,
            usage,
          ).toFixed(6)} ttft=${Math.round(ttftMs ?? totalMs)}ms total=${totalMs}ms`,
        );
      } catch (error) {
        backgroundFailure("llm-proxy metering failed", error);
      }
    };

    if (!streaming) {
      const text = await activeUpstream.text();
      const ttftMs = Date.now() - started;
      try {
        const parsed = JSON.parse(text) as { usage?: UsageShape };
        await record(toUsage(parsed.usage), ttftMs);
      } catch {
        /* 非 JSON 直接透传 */
      }
      return new Response(text, {
        status: activeUpstream.status,
        headers: {
          "Content-Type": activeUpstream.headers.get("content-type") ?? "application/json",
        },
      });
    }

    if (!activeUpstream.body) return new Response("upstream returned no body", { status: 502 });

    const reader = activeUpstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let firstChunkAt: number | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (firstChunkAt === undefined && value && value.length > 0) firstChunkAt = Date.now();
            buffer += decoder.decode(value, { stream: true });
            if (buffer.length > 2_000_000) buffer = buffer.slice(-500_000);
            controller.enqueue(value);
          }
        } catch (error) {
          backgroundFailure("llm-proxy stream failed", error);
        } finally {
          controller.close();
          await record(toUsage(usageFromSse(buffer)), firstChunkAt ? firstChunkAt - started : undefined);
        }
      },
    });

    return new Response(stream, {
      status: activeUpstream.status,
      headers: {
        "Content-Type": activeUpstream.headers.get("content-type") ?? "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  app.get("/quota", async (c) => {
    const owner = (c.req.header("x-hypercode-owner") ?? process.env.LLM_DEFAULT_OWNER ?? "tenant").trim();
    return c.json(await store.quotaStatus(owner, monthStart()));
  });

  app.get("/price/:model", (c) => c.json(priceOf(c.req.param("model"))));

  return app;
}
