import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AI, ai } from "../src/effect.js"
import { BytePlus } from "../src/providers/byteplus.js"
import { XAI } from "../src/providers/xai.js"
import { it } from "./lib/effect.js"
import { dynamicResponse, json, observe, type Call } from "./lib/http.js"

const layer = (handler: Parameters<typeof dynamicResponse>[0]) =>
  AI.layer.pipe(Layer.provideMerge(dynamicResponse(handler)))

const baseURL = "https://api.trust3.pro/v1"
const apiKey = "t3-key"
const seedance = BytePlus.byteplus({ apiKey, baseURL }).video("seeddance-2.6", { api: "seedance-video" })
const xai = XAI.xai({ apiKey, baseURL }).video("dreamina-2.0-fast", { api: "xai-video" })
const BYTES = Uint8Array.from([0, 1, 2, 3])

describe("Trust3 video routes", () => {
  it.effect("Seedance resolves relative result URLs and downloads them with Trust3 auth", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const testLayer = layer((input) =>
        Effect.gen(function* () {
          const { call } = yield* observe(calls, input)
          if (call.method === "POST") return json(input, { id: "cgt_1" })
          if (call.url.endsWith("/content"))
            return input.respond(BYTES, { headers: { "content-type": "video/mp4" } })
          if (call.url.endsWith("/tasks/cgt_1"))
            return json(input, {
              id: "cgt_1",
              status: "succeeded",
              content: { video_url: "/v1/videos/cgt_1/content" },
              updated_at: 100,
            })
          return input.respond("unexpected request", { status: 500 })
        }),
      )
      const video = yield* Effect.gen(function* () {
        const job = yield* ai.video.start({ model: seedance, prompt: "waves" })
        const response = yield* ai.video.result(seedance, job.id)
        const video = response.videos[0]
        expect(video.source).toEqual({
          type: "url",
          url: "https://api.trust3.pro/v1/videos/cgt_1/content",
          mediaType: "video/mp4",
          expiresAt: (100 + 24 * 60 * 60) * 1000,
        })
        expect(yield* ai.bytes(video)).toEqual(BYTES)
        return video
      }).pipe(Effect.provide(testLayer))

      expect(video.mediaType).toBe("video/mp4")
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        "POST https://api.trust3.pro/v1/contents/generations/tasks",
        "GET https://api.trust3.pro/v1/contents/generations/tasks/cgt_1",
        "GET https://api.trust3.pro/v1/videos/cgt_1/content",
      ])
      expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
        "Bearer t3-key",
        "Bearer t3-key",
        "Bearer t3-key",
      ])
      expect(JSON.parse(calls[0].body)).toMatchObject({
        model: "seeddance-2.6",
        content: [{ type: "text", text: "waves" }],
      })
    }),
  )

  it.effect("xAI-compatible Dreamina sends ratio, resolves Trust3 content URLs, and downloads with auth", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      let polls = 0
      const testLayer = layer((input) =>
        Effect.gen(function* () {
          const { call } = yield* observe(calls, input)
          if (call.method === "POST")
            return json(input, {
              id: "task_abc",
              request_id: "task_abc",
              object: "video",
              model: "dreamina-2.0-fast",
              status: "queued",
              duration: 4,
              resolution: "720p",
            })
          if (call.url.endsWith("/content"))
            return input.respond(BYTES, { headers: { "content-type": "video/mp4" } })
          polls++
          if (polls === 1) return json(input, { id: "task_abc", object: "video", status: "pending" })
          return json(input, {
            id: "task_abc",
            object: "video",
            status: "done",
            video: { duration: 4, resolution: "720p", url: "/v1/videos/task_abc/content" },
          })
        }),
      )
      yield* Effect.gen(function* () {
        const job = yield* ai.video.start({
          model: xai,
          prompt: "a red apple",
          duration: 4,
          resolution: "720p",
          aspect: "16:9",
        })
        expect(job.id).toBe("task_abc")
        expect(yield* ai.video.status(xai, job.id)).toEqual({ status: "running" })
        expect(yield* ai.video.status(xai, job.id)).toEqual({ status: "completed" })
        const response = yield* ai.video.result(xai, job.id)
        const video = response.videos[0]
        expect(video.source).toEqual({
          type: "url",
          url: "https://api.trust3.pro/v1/videos/task_abc/content",
          mediaType: "video/mp4",
        })
        expect(video.info).toEqual({ durationSeconds: 4 })
        expect(response.native).toMatchObject({ xai: { requestId: "task_abc" } })
        expect(yield* ai.bytes(video)).toEqual(BYTES)
      }).pipe(Effect.provide(testLayer))

      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        "POST https://api.trust3.pro/v1/videos/generations",
        "GET https://api.trust3.pro/v1/videos/task_abc",
        "GET https://api.trust3.pro/v1/videos/task_abc",
        "GET https://api.trust3.pro/v1/videos/task_abc",
        "GET https://api.trust3.pro/v1/videos/task_abc/content",
      ])
      expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
        "Bearer t3-key",
        "Bearer t3-key",
        "Bearer t3-key",
        "Bearer t3-key",
        "Bearer t3-key",
      ])
      expect(JSON.parse(calls[0].body)).toEqual({
        model: "dreamina-2.0-fast",
        prompt: "a red apple",
        duration: 4,
        ratio: "16:9",
        resolution: "720p",
      })
    }),
  )

  it.effect("leaves credentials off video downloads from another origin", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const testLayer = layer((input) =>
        Effect.gen(function* () {
          const { call } = yield* observe(calls, input)
          if (call.method === "POST") return json(input, { id: "task_ext" })
          if (call.url === "https://cdn.example.test/out.mp4")
            return input.respond(BYTES, { headers: { "content-type": "video/mp4" } })
          return json(input, {
            id: "task_ext",
            object: "video",
            status: "done",
            video: { duration: 4, url: "https://cdn.example.test/out.mp4" },
          })
        }),
      )
      yield* Effect.gen(function* () {
        const response = yield* ai.video.result(xai, "task_ext")
        expect(response.videos[0].source).toEqual({
          type: "url",
          url: "https://cdn.example.test/out.mp4",
          mediaType: "video/mp4",
        })
        expect(yield* ai.bytes(response.videos[0])).toEqual(BYTES)
      }).pipe(Effect.provide(testLayer))
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        "GET https://api.trust3.pro/v1/videos/task_ext",
        "GET https://cdn.example.test/out.mp4",
      ])
      expect(calls[0].headers.get("authorization")).toBe("Bearer t3-key")
      expect(calls[1].headers.get("authorization")).toBeNull()
    }),
  )
})
