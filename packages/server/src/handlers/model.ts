import { Model } from "@opencode/core/model"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

const secretKey = /(api[-_]?key|token|secret|password|authorization|headers)/i

/** Client consumers such as Hex only read model metadata; never expose provider secrets over /api/model. */
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (!value || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (secretKey.test(key)) continue
    out[key] = redact(entry)
  }
  return out
}

function sanitizeModel(model: Model.Info): Model.Info {
  const next = redact(model) as Model.Info
  return next
}

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "model.list",
        Effect.fnUntraced(function* (ctx) {
          const models = yield* Model.Service
          return yield* response(models.available(ctx.query.types).pipe(Effect.map((list) => list.map(sanitizeModel))))
        }),
      )
      .handle(
        "model.default",
        Effect.fnUntraced(function* () {
          const models = yield* Model.Service
          return yield* response(models.default().pipe(Effect.map((model) => (model ? sanitizeModel(model) : model))))
        }),
      )
  }),
)
