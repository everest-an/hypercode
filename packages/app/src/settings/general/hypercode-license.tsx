import { Show, createMemo, createResource, createSignal, onCleanup, onMount, type Component } from "solid-js"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import {
  HYPERCODE_PURCHASE_URL,
  hypercodeBridge,
  type HypercodeGatewayBalance,
  type HypercodeGatewayResult,
  type HypercodeLicenseStatus,
} from "./hypercode-bridge"

const TOP_UP_POLL_MS = 5_000
const TOP_UP_DEADLINE_MS = 10 * 60 * 1000

export const HypercodeLicenseSettings: Component = () => {
  const language = useLanguage()
  const global = useGlobal()
  const servers = useServers()
  const api = hypercodeBridge()
  const available = typeof window !== "undefined" && !!api?.license

  const [status, { refetch }] = createResource(
    () => available,
    () => api?.license?.getStatus().catch(() => undefined as HypercodeLicenseStatus | undefined),
  )
  const [keyInput, setKeyInput] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [gatewayBusy, setGatewayBusy] = createSignal(false)
  const [gatewayMessage, setGatewayMessage] = createSignal<string | null>(null)
  const [balance, setBalance] = createSignal<HypercodeGatewayBalance>()
  const [topUpState, setTopUpState] = createSignal<"idle" | "waiting" | "done">("idle")
  let topUpTimer: ReturnType<typeof setInterval> | undefined
  let disposed = false

  const stopTopUp = () => {
    if (topUpTimer !== undefined) clearInterval(topUpTimer)
    topUpTimer = undefined
  }

  const refreshBalance = async (detail = true) => {
    const next = await api?.gateway?.balance?.({ detail }).catch(() => undefined as HypercodeGatewayBalance | undefined)
    if (!disposed && next) setBalance(next)
    return next
  }

  const formatAmount = (value: number) =>
    new Intl.NumberFormat(language.locale(), { maximumFractionDigits: 2 }).format(value)

  const balanceText = (next: HypercodeGatewayBalance | undefined) => {
    if (!next) return undefined
    const remaining = next.remaining ?? next.balance
    const unit = next.unit ?? "USD"
    if (next.status === "funded" && next.low) {
      return language.t("settings.hypercode.gateway.low", {
        remaining: formatAmount(remaining ?? 0),
        unit,
      })
    }
    if (next.status === "funded") {
      return remaining !== undefined
        ? language.t("settings.hypercode.gateway.fundedAmount", { remaining: formatAmount(remaining), unit })
        : language.t("settings.hypercode.gateway.funded")
    }
    if (next.status === "unfunded") return language.t("settings.hypercode.gateway.unfunded")
    if (next.status === "invalid") return language.t("settings.hypercode.gateway.invalid")
    return undefined
  }

  // The engine caches config and credentials for the process lifetime. Reloading the location makes it
  // pick up the provider and key pairing/top-up just wrote, without restarting the app. This settings
  // page is not inside a ServerProvider, so resolve the local server through the global registry.
  const reloadServer = () => {
    const connection =
      servers.list.find((item) => servers.local(item)) ??
      servers.list.find((item) => servers.current(item)) ??
      servers.list[0]
    const context = connection ? global.serverCtx(ServerConnection.key(connection)) : undefined
    return context?.sdk.api.location.reload().catch(() => undefined) ?? Promise.resolve()
  }

  onMount(() => {
    if (available) void refreshBalance()
  })

  onCleanup(() => {
    disposed = true
    stopTopUp()
  })

  const activate = async () => {
    const key = keyInput().trim()
    if (!api?.license || !key || busy()) return
    setBusy(true)
    setError(null)
    try {
      const next = await api.license.activate(key)
      if (next.decision.mode === "licensed") setKeyInput("")
      else setError(language.t("settings.hypercode.activate.error"))
      await refetch()
    } catch {
      setError(language.t("settings.hypercode.activate.error"))
    } finally {
      setBusy(false)
    }
  }

  const clear = async () => {
    if (!api?.license) return
    setError(null)
    await api.license.clear()
    await refetch()
  }

  const connectGateway = async () => {
    if (!api?.gateway || gatewayBusy()) return
    setGatewayBusy(true)
    setGatewayMessage(null)
    try {
      const result: HypercodeGatewayResult = await api.gateway.connect()
      if (result.status === "connected") {
        await reloadServer()
        const next = await refreshBalance()
        setGatewayMessage(balanceText(next) ?? language.t("settings.hypercode.gateway.connected"))
      } else if (result.status === "expired") {
        setGatewayMessage(language.t("settings.hypercode.gateway.expired"))
      } else {
        setGatewayMessage(language.t("settings.hypercode.gateway.failed"))
      }
    } catch {
      setGatewayMessage(language.t("settings.hypercode.gateway.failed"))
    } finally {
      setGatewayBusy(false)
    }
  }

  const startTopUp = async () => {
    if (!api?.gateway || topUpState() === "waiting") return

    // Paying before pairing would credit an account this install cannot use: pair first, then open
    // the purchase page and poll the gateway until the balance is credited.
    const current = await api.gateway
      .balance?.({ detail: false })
      .catch(() => undefined as HypercodeGatewayBalance | undefined)
    if (current?.status === "unconfigured") {
      const connected = await api.gateway.connect().catch(() => undefined as HypercodeGatewayResult | undefined)
      if (connected?.status !== "connected") return
      await reloadServer()
    }

    await api.openExternal?.(HYPERCODE_PURCHASE_URL)
    if (disposed || topUpState() === "waiting") return

    setTopUpState("waiting")
    const deadline = Date.now() + TOP_UP_DEADLINE_MS
    stopTopUp()
    topUpTimer = setInterval(async () => {
      const next = await refreshBalance(false)
      if (disposed) return stopTopUp()
      if (next?.status === "funded") {
        stopTopUp()
        const detailed = await refreshBalance()
        setTopUpState("done")
        setGatewayMessage(balanceText(detailed) ?? language.t("settings.hypercode.gateway.connected"))
        await reloadServer()
        return
      }
      if (next?.status === "invalid") {
        stopTopUp()
        setTopUpState("idle")
        setGatewayMessage(language.t("settings.hypercode.gateway.invalid"))
        return
      }
      if (Date.now() > deadline) {
        stopTopUp()
        setTopUpState("idle")
      }
    }, TOP_UP_POLL_MS)
  }

  const title = createMemo(() => {
    const s = status()
    if (!s) return language.t("settings.hypercode.status.notActivated")
    if (s.decision.mode === "licensed") return language.t("settings.hypercode.status.proActive")
    if (s.decision.mode === "trial") {
      return s.decision.daysLeft > 0
        ? language.t("settings.hypercode.status.trial", { days: s.decision.daysLeft })
        : language.t("settings.hypercode.status.trialEnded")
    }
    return language.t("settings.hypercode.status.expired")
  })

  const detail = createMemo(() => {
    const e = error()
    if (e) return e
    const s = status()
    if (!s) return ""
    if (s.decision.mode === "licensed") {
      return s.decision.expiresAt ? `${s.decision.plan} · ${s.decision.expiresAt.slice(0, 10)}` : s.decision.plan
    }
    if (s.hasKey && s.keySuffix) return `•••• ${s.keySuffix}`
    return ""
  })

  const gatewayDetail = createMemo(() => {
    const message = gatewayMessage()
    if (message) return message
    return balanceText(balance()) ?? language.t("settings.hypercode.gateway.description")
  })

  const topUpLabel = createMemo(() => {
    const state = topUpState()
    if (state === "waiting") return language.t("settings.hypercode.topUpWaiting")
    if (state === "done") return language.t("settings.hypercode.topUpDone")
    return language.t("settings.hypercode.topUp")
  })

  return (
    <Show when={available}>
      <div class="settings-section">
        <h3 class="settings-section-title">{language.t("settings.hypercode.section")}</h3>
        <SettingsList>
          <SettingsRow title={title()} description={detail()}>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <Button size="small" variant="neutral" onClick={() => void api?.openExternal?.(HYPERCODE_PURCHASE_URL)}>
                {language.t("settings.hypercode.getPro")}
              </Button>
              <Show when={status()?.hasKey}>
                <Button size="small" variant="ghost-muted" onClick={() => void clear()}>
                  {language.t("settings.hypercode.remove")}
                </Button>
              </Show>
            </div>
          </SettingsRow>

          <Show when={status()?.decision.mode !== "licensed"}>
            <SettingsRow title={language.t("settings.hypercode.key.title")} description="">
              <div class="flex w-full items-center justify-end gap-2 sm:w-auto">
                <div class="w-full sm:w-64">
                  <TextInput
                    data-action="settings-license-key-input"
                    type="text"
                    appearance="base"
                    value={keyInput()}
                    onInput={(event) => setKeyInput(event.currentTarget.value)}
                    placeholder={language.t("settings.hypercode.key.placeholder")}
                    spellcheck={false}
                    autocomplete="off"
                    autocapitalize="off"
                    disabled={busy()}
                  />
                </div>
                <Button
                  class="shrink-0 whitespace-nowrap"
                  variant="contrast"
                  data-action="settings-license-activate"
                  disabled={!keyInput().trim() || busy()}
                  onClick={() => void activate()}
                >
                  {language.t("settings.hypercode.activate")}
                </Button>
              </div>
            </SettingsRow>
          </Show>

          <Show when={!!api?.gateway}>
            <SettingsRow title={language.t("settings.hypercode.gateway.title")} description={gatewayDetail()}>
              <div class="flex flex-wrap items-center justify-end gap-2">
                <Button
                  class="shrink-0 whitespace-nowrap"
                  variant="contrast"
                  data-action="settings-gateway-connect"
                  disabled={gatewayBusy()}
                  onClick={() => void connectGateway()}
                >
                  {gatewayBusy()
                    ? language.t("settings.hypercode.gateway.waiting")
                    : language.t("settings.hypercode.gateway.connect")}
                </Button>
                <Button
                  size="small"
                  variant="neutral"
                  disabled={topUpState() === "waiting"}
                  onClick={() => void startTopUp()}
                >
                  {topUpLabel()}
                </Button>
              </div>
            </SettingsRow>
          </Show>
        </SettingsList>
      </div>
    </Show>
  )
}
