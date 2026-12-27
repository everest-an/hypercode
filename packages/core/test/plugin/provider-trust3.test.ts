import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Config } from "@opencode/core/config"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { Trust3Plugin, trust3Model } from "@opencode/core/plugin/provider/trust3"
import { Provider } from "@opencode/core/provider"
import { Document, Info } from "@opencode/schema/config"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"

const it = testEffect(Layer.merge(PluginTestLayer, Config.testLayer()))
const decode = Schema.decodeUnknownSync(Info)

function configuration(settings: { baseURL?: string; apiKey?: string }) {
  return new Document({
    type: "document",
    info: decode({ providers: { trust3: { settings } } }),
  })
}

describe("Trust3 video models", () => {
  test("classifies Seedance, Dreamina and Grok video IDs as video models with their protocol packages", () => {
    for (const id of ["seeddance-2.6", "seeddance-2.0-fast", "seedance-2.0"]) {
      expect(trust3Model(id)).toMatchObject({
        id,
        type: "video",
        package: "@opencode/ai/providers/byteplus/videos",
        tools: false,
        input: ["text", "image", "video", "audio"],
        output: ["video"],
      })
    }
    for (const id of ["dreamina-2.0-fast", "grok-imagine-video", "grok-imagine-video-1.5", "grok-video"]) {
      expect(trust3Model(id)).toMatchObject({
        id,
        type: "video",
        package: "@opencode/ai/providers/xai/videos",
        tools: false,
        input: ["text", "image", "audio"],
        output: ["video"],
      })
    }
    expect(trust3Model("deepseek-flash").type).toBeUndefined()
    expect(trust3Model("grok-4.5").type).toBeUndefined()
    expect(trust3Model("grok-4.5").tools).toBe(true)
  })

  it.live("discovers Trust3 video models into the video catalog", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const requests: Array<{ authorization: string | null; path: string }> = []
        const server = Bun.serve({
          port: 0,
          fetch: (request) => {
            const url = new URL(request.url)
            requests.push({ authorization: request.headers.get("authorization"), path: url.pathname })
            if (url.pathname !== "/v1/models") return new Response("Not found", { status: 404 })
            return Response.json({
              data: [
                { id: "deepseek-flash" },
                { id: "seeddance-2.6" },
                { id: "dreamina-2.0-fast" },
                { id: "grok-imagine-video-1.5" },
              ],
            })
          },
        })
        return { requests, server }
      }),
      ({ requests, server }) =>
        Effect.gen(function* () {
          expect(ProviderPlugins.map((item) => item.id)).toContain(Trust3Plugin.id)
          const config = yield* Config.Test
          yield* config.setEntries([
            configuration({ baseURL: `${server.url.origin}/v1`, apiKey: "secret" }),
          ])
          const plugin = yield* Plugin.Service
          const host = yield* PluginHost.make(plugin, "test")
          yield* Trust3Plugin.effect(host)

          const providers = yield* Provider.Service
          const models = yield* Model.Service
          const providerID = Provider.ID.make("trust3")
          const videos = yield* eventually(
            models.available(["video"]),
            (items) => items.length === 3,
          )
          expect(videos.map((model) => String(model.id)).toSorted()).toEqual([
            "dreamina-2.0-fast",
            "grok-imagine-video-1.5",
            "seeddance-2.6",
          ])
          expect(videos.find((model) => model.id === "seeddance-2.6")).toMatchObject({
            providerID,
            type: "video",
            package: "@opencode/ai/providers/byteplus/videos",
            family: "seedance",
            name: "SeedDance 2.6",
            capabilities: { tools: false, input: ["text", "image", "video", "audio"], output: ["video"] },
          })
          expect(videos.find((model) => model.id === "dreamina-2.0-fast")).toMatchObject({
            providerID,
            type: "video",
            package: "@opencode/ai/providers/xai/videos",
            family: "dreamina",
            name: "Dreamina 2.0 Fast",
            capabilities: { tools: false, input: ["text", "image", "audio"], output: ["video"] },
          })
          expect(videos.find((model) => model.id === "grok-imagine-video-1.5")).toMatchObject({
            providerID,
            type: "video",
            package: "@opencode/ai/providers/xai/videos",
            family: "grok",
            capabilities: { tools: false, input: ["text", "image", "audio"], output: ["video"] },
          })
          const chat = yield* eventually(
            models.get(providerID, Model.ID.make("deepseek-flash")),
            (model) => model !== undefined,
          )
          expect(chat).toMatchObject({
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          })
          expect(chat?.type).toBeUndefined()
          expect((yield* providers.get(providerID))?.settings).toEqual({
            baseURL: `${server.url.origin}/v1`,
            provider: "trust3",
            apiKey: "secret",
          })
          expect(requests).toContainEqual({ authorization: "Bearer secret", path: "/v1/models" })
        }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    ),
  )
})
