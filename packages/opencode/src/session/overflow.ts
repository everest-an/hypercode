import type { Config } from "@/config/config"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import type { MessageV2 } from "./message-v2"

const COMPACTION_BUFFER = 20_000

export function usable(input: { cfg: ConfigV1.Info; model: Provider.Model; outputTokenMax?: number }) {
  const context = input.model.limit.context
  if (context === 0) return 0

  const output = ProviderTransform.maxOutputTokens(input.model, input.outputTokenMax)
  const configured = input.cfg.compaction?.reserved
  const reserved = configured ?? Math.min(COMPACTION_BUFFER, output)
  // When the provider exposes a separate input limit, reserve the compaction
  // buffer there. When it exposes only a combined context window, the output
  // budget alone left no room for token-estimate error: a 1M-token request
  // came back 588 tokens over the limit and the turn failed. Keep a
  // proportional buffer there, capped so tiny windows still leave usable
  // room.
  const buffer =
    configured ?? Math.min(COMPACTION_BUFFER, Math.max(1_000, Math.floor(context * 0.02)))
  return input.model.limit.input
    ? Math.max(0, input.model.limit.input - reserved)
    : Math.max(0, context - output - buffer)
}

export function isOverflow(input: {
  cfg: ConfigV1.Info
  tokens: SessionV1.Assistant["tokens"]
  model: Provider.Model
  outputTokenMax?: number
}) {
  if (input.cfg.compaction?.auto === false) return false
  if (input.model.limit.context === 0) return false

  const count =
    input.tokens.total || input.tokens.input + input.tokens.output + input.tokens.cache.read + input.tokens.cache.write
  return count >= usable(input)
}
