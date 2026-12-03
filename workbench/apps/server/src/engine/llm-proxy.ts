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
import type { Store } from "../db.ts";
import { backgroundFailure } from "../log.ts";
import { costOf, priceOf, type ModelUsage } from "./llm.ts";

interface UsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

function upstreamConfig() {
  const base = (process.env.LLM_UPSTREAM_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/+$/, "");
  const key = process.env.LLM_UPSTREAM_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
  return { base, key };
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

export function llmProxyRoutes(store: Store): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    const expected = (process.env.INTERNAL_LLM_TOKEN ?? process.env.TOKEN_ENCRYPTION_KEY ?? "").trim();
    if (!expected || c.req.header("x-hypercode-internal") !== expected)
      return c.json({ error: { message: "unauthorized" } }, 401);
    await next();
  });

  app.post("/chat/completions", async (c) => {
    const { base, key } = upstreamConfig();
    if (!key) return c.json({ error: { message: "upstream api key missing" } }, 500);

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

    // 额度校验：超出免费/套餐额度直接拦截（402 + 升级引导）
    const quota = await store.quotaStatus(owner, monthStart());
    if (quota.exceeded) {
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

    const upstreamUrl = `${base}/chat/completions`;
    if (upstreamUrl.includes("/internal/llm/")) {
      return c.json({ error: { message: "upstream points to itself (loop)" } }, 500);
    }

    const started = Date.now();
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
    });

    const record = async (usage: ModelUsage) => {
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
        console.log(
          `[metering] model=${model} owner=${owner} in=${usage.promptTokens} out=${usage.completionTokens} cost=${costOf(
            model,
            usage,
          ).toFixed(6)} ${Date.now() - started}ms`,
        );
      } catch (error) {
        backgroundFailure("llm-proxy metering failed", error);
      }
    };

    if (!streaming) {
      const text = await upstream.text();
      try {
        const parsed = JSON.parse(text) as { usage?: UsageShape };
        await record(toUsage(parsed.usage));
      } catch {
        /* 非 JSON 直接透传 */
      }
      return new Response(text, {
        status: upstream.status,
        headers: { "Content-Type": upstream.headers.get("content-type") ?? "application/json" },
      });
    }

    if (!upstream.body) return new Response("upstream returned no body", { status: 502 });

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            if (buffer.length > 2_000_000) buffer = buffer.slice(-500_000);
            controller.enqueue(value);
          }
        } catch (error) {
          backgroundFailure("llm-proxy stream failed", error);
        } finally {
          controller.close();
          await record(toUsage(usageFromSse(buffer)));
        }
      },
    });

    return new Response(stream, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "text/event-stream",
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
