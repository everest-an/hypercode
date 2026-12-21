import { Effect, Schema } from "effect"
import { createLocalProviderPlugin, type LocalModel } from "./local.js"

const providerID = "trust3"

const RemoteModel = Schema.Struct({
  id: Schema.String,
})

const Response = Schema.Struct({
  data: Schema.Array(RemoteModel),
})

function family(id: string): string | null {
  const lower = id.toLowerCase()
  if (lower.startsWith("claude-opus")) return "claude-opus"
  if (lower.startsWith("claude-sonnet")) return "claude-sonnet"
  if (lower.startsWith("claude-haiku")) return "claude-haiku"
  if (lower.startsWith("claude-fable")) return "claude-fable"
  if (lower.startsWith("claude")) return "claude"
  if (lower.startsWith("deepseek")) return "deepseek"
  if (lower.startsWith("gpt")) return "gpt"
  if (lower.startsWith("gemini")) return "gemini"
  if (lower.startsWith("glm")) return "glm"
  if (lower.startsWith("kimi")) return "kimi"
  if (lower.startsWith("minimax")) return "minimax"
  if (lower.startsWith("qwen")) return "qwen"
  return null
}

function context(id: string): number {
  const lower = id.toLowerCase()
  if (lower.startsWith("claude")) {
    if (/5-5|5\.5|fable/.test(lower)) return 1_000_000
    return 200_000
  }
  if (lower.startsWith("deepseek")) return 128_000
  if (lower.startsWith("gpt")) return /6/.test(lower) ? 1_000_000 : 200_000
  if (lower.startsWith("gemini")) return 1_000_000
  return 128_000
}

function model(id: string): LocalModel {
  const lower = id.toLowerCase()
  return {
    id,
    name: id,
    family: family(id),
    tools: true,
    vision: lower.startsWith("claude") || lower.startsWith("gpt") || lower.startsWith("gemini"),
    context: context(id),
  }
}

// One Trust3 provider accepts any Trust3 API key. After the key connects, `/v1/models` reports the models that
// key's group can use, so Claude, DeepSeek, GPT and other keys configure themselves without picking a provider.
export const Trust3Plugin = createLocalProviderPlugin<string>({
  id: "opencode.provider.trust3",
  providerID,
  name: "Trust3",
  origin: "https://api.trust3.pro",
  discover: (client) =>
    Effect.gen(function* () {
      const response = yield* client.getJson("/v1/models", Response)
      return response.data
        .map((item) => item.id)
        .filter((id) => id.length > 0)
        .toSorted((a, b) => a.localeCompare(b))
    }),
  model,
})()
