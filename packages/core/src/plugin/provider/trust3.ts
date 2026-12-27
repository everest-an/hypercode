import { Effect, Schema } from "effect"
import { createLocalProviderPlugin, type LocalModel } from "./local.js"

const providerID = "trust3"

const RemoteModel = Schema.Struct({
  id: Schema.String,
})

const Response = Schema.Struct({
  data: Schema.Array(RemoteModel),
})

const DISPLAY_NAMES: Record<string, string> = {
  "claude-opus-5-6": "Claude Opus 5.6",
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-opus-5": "Claude Opus 5",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-fable-5-1": "Claude Fable 5.1",
  "claude-fable-5": "Claude Fable 5",
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-haiku-4-5": "Claude Haiku 4.5",
  "claude-sonnet-4-5": "Claude Sonnet 4.5",
  "claude-3-5-sonnet-20241022": "Claude 3.5 Sonnet",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-5.5": "GPT-5.5",
  "gpt-5.4": "GPT-5.4",
  "gpt-5.4-mini": "GPT-5.4 Mini",
  "gpt-5.3-codex": "GPT-5.3 Codex",
  "gpt-5.2": "GPT-5.2",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini-3.1-flash-lite": "Gemini 3.1 Flash Lite",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "deepseek-v4-pro-0813": "DeepSeek V4 Pro (0813)",
  "deepseek-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-flash-0731": "DeepSeek V4 Flash (0731)",
  "deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash (1017)",
  "deepseek-v4.1-flash-1214": "DeepSeek V4.1 Flash (1214)",
  "glm-5.4": "GLM-5.4",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-flash": "GLM-5.3 Flash",
  "glm-5.3-flashx": "GLM-5.3 FlashX",
  "glm-5.2": "GLM-5.2",
  "glm-5.1": "GLM-5.1",
  "glm-4.7-flash": "GLM-4.7 Flash",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "kimi-k3": "Kimi K3",
  "kimi-k2.8": "Kimi K2.8",
  "kimi-k2.7-code": "Kimi K2.7 Code",
  "kimi-k2.6": "Kimi K2.6",
  "minimax-m4": "MiniMax M4",
  "minimax-m3.1-flash": "MiniMax M3.1 Flash",
  "minimax-m3": "MiniMax M3",
  "minimax-m2.7": "MiniMax M2.7",
  "minimax-m2.7-highspeed": "MiniMax M2.7 Highspeed",
  "qwen3.8-max": "Qwen 3.8 Max",
  "qwen3.7-max": "Qwen 3.7 Max",
  "qwen3.8-flash": "Qwen 3.8 Flash",
  "hy4-preview": "Hunyuan Hy4 Preview",
  "hy3": "Hunyuan Hy3",
  "mimo-v2.6-pro": "MiMo V2.6 Pro",
  "mimo-v2.6-flash": "MiMo V2.6 Flash",
  "mimo-v2.5-pro": "MiMo V2.5 Pro",
  "grok-4.6": "Grok 4.6",
  "grok-4.5": "Grok 4.5",
  "grok-imagine-video": "Grok Imagine Video",
  "grok-imagine-video-1.5": "Grok Imagine Video 1.5",
  "grok-imagine-video-1.5-lite": "Grok Imagine Video 1.5 Lite",
  "dreamina-2.0-fast": "Dreamina 2.0 Fast",
  "seeddance-2.6": "SeedDance 2.6",
  "seeddance-2.6-flash": "SeedDance 2.6 Flash",
  "seeddance-2.5": "SeedDance 2.5",
  "seeddance-2.5-flash": "SeedDance 2.5 Flash",
  "seeddance-2.0": "SeedDance 2.0",
  "seeddance-2.0-fast": "SeedDance 2.0 Fast",
  "seeddance-2.0-mini": "SeedDance 2.0 Mini",
  "seedance-2.6": "SeedDance 2.6",
  "seedance-2.6-flash": "SeedDance 2.6 Flash",
  "seedance-2.5": "SeedDance 2.5",
  "seedance-2.5-flash": "SeedDance 2.5 Flash",
  "seedance-2.0": "SeedDance 2.0",
  "seedance-2.0-fast": "SeedDance 2.0 Fast",
  "seedance-2.0-mini": "SeedDance 2.0 Mini",
}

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
  if (lower.startsWith("mimo")) return "mimo"
  if (lower.startsWith("grok")) return "grok"
  if (lower.startsWith("dreamina")) return "dreamina"
  if (lower.startsWith("seeddance") || lower.startsWith("seedance")) return "seedance"
  if (lower.startsWith("hy") || lower.startsWith("hunyuan")) return "hunyuan"
  return null
}

function context(id: string): number {
  const lower = id.toLowerCase()
  if (lower.startsWith("claude")) {
    if (/5-5|5\.5|5-6|5\.6|fable/.test(lower)) return 1_000_000
    return 200_000
  }
  if (lower.startsWith("deepseek")) return 128_000
  if (lower.startsWith("gpt")) return /6|5\./.test(lower) ? 400_000 : 200_000
  if (lower.startsWith("gemini") || lower.startsWith("minimax-m4")) return 1_000_000
  if (lower.startsWith("kimi") || lower.startsWith("hy4")) return 256_000
  return 128_000
}

export function modelDisplayName(id: string): string {
  return DISPLAY_NAMES[id.toLowerCase()] ?? id
}

const SEEDANCE_VIDEO_PACKAGE = "@opencode/ai/providers/byteplus/videos"
const XAI_VIDEO_PACKAGE = "@opencode/ai/providers/xai/videos"

function videoModel(id: string): LocalModel | undefined {
  const lower = id.toLowerCase()
  if (lower.startsWith("seeddance") || lower.startsWith("seedance")) {
    return {
      id,
      name: modelDisplayName(id),
      family: family(id),
      tools: false,
      type: "video",
      package: SEEDANCE_VIDEO_PACKAGE,
      input: ["text", "image", "video", "audio"],
      output: ["video"],
    }
  }
  if (lower.startsWith("dreamina") || lower.startsWith("grok-imagine-video") || lower.startsWith("grok-video")) {
    return {
      id,
      name: modelDisplayName(id),
      family: family(id),
      tools: false,
      type: "video",
      package: XAI_VIDEO_PACKAGE,
      input: ["text", "image", "audio"],
      output: ["video"],
    }
  }
  return undefined
}

export function trust3Model(id: string): LocalModel {
  const video = videoModel(id)
  if (video) return video
  const lower = id.toLowerCase()
  return {
    id,
    name: modelDisplayName(id),
    family: family(id),
    tools: true,
    vision:
      lower.startsWith("claude") ||
      lower.startsWith("gpt") ||
      lower.startsWith("gemini") ||
      lower.startsWith("minimax-m4") ||
      lower.startsWith("grok"),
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
  model: trust3Model,
})()
