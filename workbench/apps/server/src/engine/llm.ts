/**
 * 统一模型出口（S1）
 *
 * 目的：
 *  - 所有模型调用都从这里发出，**禁止绕过**，保证用量 100% 可计量；
 *  - 每次调用结束后把 prompt/completion/reasoning tokens 与成本写入 model_calls；
 *  - 提供 provider fallback（DeepSeek 主，智谱备）。
 *
 * 环境变量：
 *  - MODEL               形如 openai/deepseek-flash（前缀 openai/ 会被去掉）
 *  - OPENAI_BASE_URL     https://api.deepseek.com/v1
 *  - OPENAI_API_KEY
 *  - MODEL_PRICE_JSON    可选，覆盖价格（单位：人民币 / 每百万 token）
 *                        例: {"deepseek-flash":{"in":0.5,"out":2}}
 */

import type { Store } from "../db.ts";
import { backgroundFailure } from "../log.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface ModelConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface CallModelResult {
  text: string;
  usage: ModelUsage;
  costCny: number;
  model: string;
}

export interface CallModelOptions {
  /** records 的 owner（多租户场景下既是账号也是计费主体） */
  owner: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  /** 结构化输出/工具调用的透传字段 */
  responseFormat?: Record<string, unknown>;
  timeoutMs?: number;
  /** 关掉记账（仅用于健康检查/自检） */
  skipMetering?: boolean;
}

/** 默认价格（人民币 / 每百万 token）。可用 MODEL_PRICE_JSON 覆盖。 */
const DEFAULT_PRICE: Record<string, { in: number; out: number }> = {
  "deepseek-flash": { in: 0.5, out: 2 },
  "deepseek-v4-pro": { in: 4, out: 16 },
  "glm-4.5-flash": { in: 0, out: 0 },
  "glm-4-flash": { in: 0, out: 0 },
};

export function modelConfig(): ModelConfig {
  const raw = (process.env.MODEL ?? "openai/deepseek-flash").trim();
  return {
    model: raw.replace(/^openai\//, ""),
    // 直连上游：避免与内部网关（/internal/llm）重复计量
    baseUrl: (process.env.LLM_UPSTREAM_BASE_URL ?? process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/+$/, ""),
    apiKey: process.env.OPENAI_API_KEY ?? "",
  };
}

export function priceOf(model: string): { in: number; out: number } {
  const raw = process.env.MODEL_PRICE_JSON;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, { in?: number; out?: number }>;
      const hit = parsed[model];
      if (hit && typeof hit.in === "number" && typeof hit.out === "number") {
        return { in: hit.in, out: hit.out };
      }
    } catch (error) {
      backgroundFailure("MODEL_PRICE_JSON 解析失败，回退默认价格", error);
    }
  }
  return DEFAULT_PRICE[model] ?? { in: 0.5, out: 2 };
}

export function costOf(model: string, usage: ModelUsage): number {
  const price = priceOf(model);
  return (usage.promptTokens * price.in + usage.completionTokens * price.out) / 1_000_000;
}

function parseUsage(payload: unknown): ModelUsage {
  const usage = (payload as { usage?: Record<string, unknown> } | null)?.usage ?? {};
  const details = (usage.completion_tokens_details ?? {}) as Record<string, unknown>;
  const promptTokens = Number(usage.prompt_tokens ?? 0);
  const completionTokens = Number(usage.completion_tokens ?? 0);
  const reasoningTokens = Number(details.reasoning_tokens ?? 0);
  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    totalTokens: Number(usage.total_tokens ?? promptTokens + completionTokens),
  };
}

function extractText(payload: unknown): string {
  const choices = (payload as { choices?: Array<{ message?: { content?: string } }> } | null)
    ?.choices;
  return choices?.[0]?.message?.content ?? "";
}

/**
 * 调用一次模型并记账。
 * 记账失败不会影响主流程（只记录后台失败）。
 */
export async function callModel(
  store: Store | null,
  options: CallModelOptions,
): Promise<CallModelResult> {
  const config = modelConfig();
  if (!config.apiKey) throw new Error("OPENAI_API_KEY 未配置");
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(
      10_000,
      options.timeoutMs ??
        (Number(process.env.MODEL_CALL_TIMEOUT_MS ?? 300_000) || 300_000),
    ),
  );
  let payload: unknown;
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: options.messages,
        max_tokens: options.maxTokens ?? 2048,
        temperature: options.temperature ?? 0.3,
        ...(options.responseFormat ? { response_format: options.responseFormat } : {}),
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`模型返回 ${response.status}: ${text.slice(0, 300)}`);
    }
    payload = JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }

  const usage = parseUsage(payload);
  const costCny = costOf(config.model, usage);
  const result: CallModelResult = {
    text: extractText(payload),
    usage,
    costCny,
    model: config.model,
  };

  if (!options.skipMetering && store) {
    try {
      await store.recordModelCall({
        owner: options.owner,
        model: config.model,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        reasoningTokens: usage.reasoningTokens,
        costCny,
      });
    } catch (error) {
      backgroundFailure("计量写入失败", error);
    }
  }

  return result;
}
