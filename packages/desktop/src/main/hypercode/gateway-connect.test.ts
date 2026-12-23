import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { checkGatewayBalance, GATEWAY_PROVIDER_ID } from "./gateway-connect"

async function withAuth(run: (dataDir: string) => Promise<void>) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hypercode-balance-"))
  await writeFile(
    path.join(dataDir, "auth.json"),
    JSON.stringify({ [GATEWAY_PROVIDER_ID]: { type: "api", key: "sk-test" } }),
  )
  try {
    await run(dataDir)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
}

const reply = (status: number, body: unknown) => async () => ({ status, json: async () => body })

describe("trust3 gateway balance", () => {
  test("reads balance, quota and subscription data from /v1/usage and flags low balances", async () => {
    const cases = [
      {
        name: "pay-as-you-go low balance",
        body: { mode: "unrestricted", isValid: true, balance: 0.75, remaining: 0.75, unit: "USD" },
        expected: { status: "funded", low: true, balance: 0.75, remaining: 0.75, unit: "USD" },
      },
      {
        name: "subscription allowance nearly used",
        body: {
          mode: "unrestricted",
          isValid: true,
          planName: "Pro",
          remaining: 0.4,
          subscription: { daily_limit_usd: 5, daily_usage_usd: 4.6 },
        },
        expected: { status: "funded", low: true, remaining: 0.4, planName: "Pro" },
      },
      {
        name: "quota limited key",
        body: {
          mode: "quota_limited",
          isValid: true,
          quota: { limit: 20, used: 5, remaining: 15, unit: "USD" },
        },
        expected: { status: "funded", low: false, remaining: 15, unit: "USD" },
      },
      {
        name: "exhausted balance",
        body: { mode: "unrestricted", isValid: true, balance: 0, remaining: 0 },
        expected: { status: "unfunded", balance: 0, remaining: 0 },
      },
      {
        name: "unlimited subscription",
        body: { mode: "unrestricted", isValid: true, planName: "Unlimited", remaining: -1 },
        expected: { status: "funded", planName: "Unlimited" },
      },
    ]
    for (const item of cases) {
      await withAuth(async (dataDir) => {
        const result = await checkGatewayBalance({
          dataDir,
          fetchImpl: reply(200, item.body),
        })
        expect(result).toMatchObject(item.expected)
      })
    }
  })

  test("maps authentication and payment failures", async () => {
    await withAuth(async (dataDir) => {
      expect(await checkGatewayBalance({ dataDir, fetchImpl: reply(401, {}) })).toEqual({ status: "invalid" })
      expect(await checkGatewayBalance({ dataDir, fetchImpl: reply(402, {}) })).toEqual({ status: "unfunded" })
      expect(
        await checkGatewayBalance({
          dataDir,
          fetchImpl: async () => {
            throw new Error("offline")
          },
        }),
      ).toEqual({ status: "unreachable" })
    })
  })

  test("light mode polls /v1/models and falls back when /v1/usage is missing", async () => {
    await withAuth(async (dataDir) => {
      const urls: string[] = []
      const fetchImpl = async (url: string) => {
        urls.push(url)
        if (url.endsWith("/usage")) return { status: 404, json: async () => ({}) }
        return { status: url.endsWith("/models") ? 403 : 500, json: async () => ({}) }
      }
      expect(await checkGatewayBalance({ dataDir, fetchImpl })).toEqual({ status: "unfunded" })
      expect(urls).toEqual(["https://api.trust3.pro/v1/usage", "https://api.trust3.pro/v1/models"])

      urls.length = 0
      expect(await checkGatewayBalance({ dataDir, fetchImpl, detail: false })).toEqual({ status: "unfunded" })
      expect(urls).toEqual(["https://api.trust3.pro/v1/models"])
    })
  })

  test("reports unconfigured without a gateway key", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "hypercode-balance-empty-"))
    try {
      expect(await checkGatewayBalance({ dataDir, fetchImpl: reply(200, {}) })).toEqual({ status: "unconfigured" })
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})
