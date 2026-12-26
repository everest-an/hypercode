import { createSignal } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { showToast } from "@/shell/notifications/toast"
import {
  HYPERCODE_PURCHASE_URL,
  hypercodeBridge,
  type HypercodeGatewayBalance,
  type HypercodeGatewayResult,
} from "./hypercode-bridge"

const TOP_UP_POLL_MS = 3_000

const TOP_UP_DEADLINE_MS = 10 * 60 * 1000

const BALANCE_STALE_MS = 60_000

export type HypercodeAccountAction = "idle" | "connecting" | "waiting" | "done"

const [balance, setBalance] = createSignal<HypercodeGatewayBalance>()

const [action, setAction] = createSignal<HypercodeAccountAction>("idle")

const [message, setMessage] = createSignal<string | null>(null)

const [pairingCode, setPairingCode] = createSignal<string | undefined>()

let lastBalanceAt = 0

let topUpTimer: ReturnType<typeof setInterval> | undefined

let doneTimer: ReturnType<typeof setTimeout> | undefined

let actionEpoch = 0

let stopCodeListener: (() => void) | undefined

type Language = ReturnType<typeof useLanguage>

function stopTopUpTimer() {
  if (topUpTimer !== undefined) clearInterval(topUpTimer)
  topUpTimer = undefined
}

function clearPairingListener() {
  stopCodeListener?.()
  stopCodeListener = undefined
  setPairingCode(undefined)
}

function balanceAmount(value: HypercodeGatewayBalance | undefined) {
  return value?.remaining ?? value?.balance
}

export function gatewayBalanceText(next: HypercodeGatewayBalance | undefined, language: Language) {
  if (!next) return undefined
  const remaining = balanceAmount(next)
  const unit = next.unit ?? "USD"

  const format = (value: number) => new Intl.NumberFormat(language.locale(), { maximumFractionDigits: 2 }).format(value)

  if (next.status === "funded" && next.low) {
    return language.t("settings.hypercode.gateway.low", {
      remaining: format(remaining ?? 0),
      unit,
    })
  }

  if (next.status === "funded") {
    return remaining !== undefined
      ? language.t("settings.hypercode.gateway.fundedAmount", { remaining: format(remaining), unit })
      : language.t("settings.hypercode.gateway.funded")
  }

  if (next.status === "unfunded") return language.t("settings.hypercode.gateway.unfunded")

  if (next.status === "invalid") return language.t("settings.hypercode.gateway.invalid")

  return undefined
}

/**
 * Shared HyperCode account/top-up state for the titlebar, settings and session error dialogs.
 *
 * One-click pairing writes a fresh key through the local server integration API, so the v2 credential
 * table — not only the legacy auth.json — is authoritative for subsequent requests. Top-up polls the
 * same account's /v1/usage until the credit lands, then reloads the server so the next request works
 * without restarting the app.
 */
export function useHypercodeAccount() {
  const language = useLanguage()
  const global = useGlobal()
  const servers = useServers()
  const api = hypercodeBridge()
  const available = () => typeof window !== "undefined" && !!api?.gateway

  const localContext = () => {
    const connection =
      servers.list.find((item) => servers.local(item)) ??
      servers.list.find((item) => servers.current(item)) ??
      servers.list[0]

    return connection ? global.serverCtx(ServerConnection.key(connection)) : undefined
  }

  const reloadServer = () =>
    localContext()
      ?.sdk.api.location.reload()
      .catch(() => undefined) ?? Promise.resolve()

  const refreshBalance = async (detail = true) => {
    if (!api?.gateway?.balance) return undefined
    lastBalanceAt = Date.now()
    const next = await api.gateway.balance({ detail }).catch(() => undefined)

    if (next) setBalance(next)

    return next ?? balance()
  }

  const refreshBalanceIfStale = (force = false) => {
    if (!force && Date.now() - lastBalanceAt < BALANCE_STALE_MS) return Promise.resolve(balance())

    return refreshBalance(true)
  }

  const connectInternal = async (epoch: number): Promise<HypercodeGatewayResult | undefined> => {
    if (!api?.gateway) {
      if (epoch === actionEpoch) setAction("idle")

      return undefined
    }

    clearPairingListener()
    stopCodeListener = api.gateway.onCode?.((code) => {
      if (epoch !== actionEpoch) return
      setPairingCode(code.userCode)
    })

    try {
      const result = await api.gateway.connect()

      if (epoch !== actionEpoch) return result

      if (result.status === "expired") {
        setMessage(language.t("settings.hypercode.gateway.expired"))
        setAction("idle")

        return result
      }

      if (result.status !== "connected") {
        setMessage(language.t("settings.hypercode.gateway.failed"))
        setAction("idle")

        return result
      }

      const context = localContext()

      if (!context || !result.apiKey) {
        setMessage(language.t("settings.hypercode.gateway.failed"))
        setAction("idle")

        return { status: "cancelled", reason: "server-unavailable" }
      }

      // Store the paired key in the v2 credential store. Without this, only auth.json (a legacy
      // compatibility file) changes while the engine keeps using whatever key the config/DB held.
      await context.sdk.api.integration.connect.key({
        integrationID: "trust3",
        key: result.apiKey,
        label: "HyperCode Desktop",
      })
      await context.sdk.api.location.reload().catch(() => undefined)
      const next = await refreshBalance(true)

      if (epoch !== actionEpoch) return result
      setAction("idle")
      setMessage(gatewayBalanceText(next, language) ?? language.t("settings.hypercode.gateway.connected"))

      return result
    } catch (error) {
      if (epoch === actionEpoch) {
        console.warn("[hypercode] gateway connect failed", error)
        setMessage(language.t("settings.hypercode.gateway.failed"))
        setAction("idle")
      }

      return { status: "cancelled", reason: "credential-save-failed" }
    } finally {
      if (epoch === actionEpoch) clearPairingListener()
    }
  }

  const connect = async () => {
    if (!api?.gateway || action() === "connecting" || action() === "waiting") return undefined
    if (doneTimer !== undefined) clearTimeout(doneTimer)
    doneTimer = undefined
    const epoch = ++actionEpoch
    setAction("connecting")
    setMessage(null)
    setPairingCode(undefined)

    return connectInternal(epoch)
  }

  const cancel = async () => {
    const current = action()

    if (current !== "connecting" && current !== "waiting") return
    ++actionEpoch
    const pendingConnection = current === "connecting"
    stopTopUpTimer()
    clearPairingListener()
    setAction("idle")
    setMessage(null)

    if (pendingConnection) await api?.gateway?.cancel?.().catch(() => undefined)
  }

  const startTopUp = async () => {
    if (!api?.gateway || action() === "connecting" || action() === "waiting") return
    if (doneTimer !== undefined) clearTimeout(doneTimer)
    doneTimer = undefined
    const epoch = ++actionEpoch
    setAction("connecting")
    setMessage(null)
    setPairingCode(undefined)

    let current = await refreshBalance(true)

    if (epoch !== actionEpoch) return

    if (!current || current.status === "unconfigured" || current.status === "invalid") {
      const connected = await connectInternal(epoch)

      if (epoch !== actionEpoch || !connected || connected.status !== "connected") return
      current = balance() ?? (await refreshBalance(true))

      if (epoch !== actionEpoch) return
    }

    if (!current) {
      setAction("idle")
      setMessage(language.t("settings.hypercode.gateway.failed"))

      return
    }

    const wasUnfunded = current.status === "unfunded"
    const baseline = balanceAmount(current)

    try {
      await api.openExternal?.(HYPERCODE_PURCHASE_URL)
    } catch {
      if (epoch === actionEpoch) {
        setAction("idle")
        setMessage(language.t("settings.hypercode.gateway.failed"))
      }

      return
    }

    if (epoch !== actionEpoch) return

    setAction("waiting")
    const deadline = Date.now() + TOP_UP_DEADLINE_MS
    stopTopUpTimer()
    let checking = false
    topUpTimer = setInterval(async () => {
      if (action() !== "waiting" || epoch !== actionEpoch) return stopTopUpTimer()

      if (checking) return
      checking = true

      try {
        const next = await refreshBalance(true)

        if (epoch !== actionEpoch || action() !== "waiting") return stopTopUpTimer()

        if (!next) return

        if (next.status === "invalid") {
          stopTopUpTimer()
          setAction("idle")
          setMessage(language.t("settings.hypercode.gateway.invalid"))

          return
        }

        const now = balanceAmount(next)

        const credited =
          next.status === "funded" &&
          (wasUnfunded
            ? now === undefined || now > 0
            : baseline === undefined
              ? now !== undefined && now > 0
              : now !== undefined && now > baseline + 0.000001)

        if (credited) {
          stopTopUpTimer()
          setAction("done")
          const detailed = await refreshBalance(true)

          if (epoch !== actionEpoch) return
          const text = gatewayBalanceText(detailed ?? next, language)
          setMessage(text ?? language.t("settings.hypercode.gateway.connected"))
          await reloadServer()

          if (epoch !== actionEpoch) return
          showToast({
            variant: "success",
            title: language.t("settings.hypercode.topUpDone"),
            description: text,
          })
          if (doneTimer !== undefined) clearTimeout(doneTimer)
          doneTimer = setTimeout(() => {
            if (action() === "done") setAction("idle")
            doneTimer = undefined
          }, 4_000)

          return
        }

        if (Date.now() > deadline) {
          stopTopUpTimer()
          setAction("idle")
          setMessage(language.t("settings.hypercode.topUpExpired"))
        }
      } finally {
        checking = false
      }
    }, TOP_UP_POLL_MS)
  }

  return {
    available,
    balance,
    action,
    message,
    pairingCode,
    connect,
    cancel,
    startTopUp,
    refreshBalance,
    refreshBalanceIfStale,
    reloadServer,
  }
}
