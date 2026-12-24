import { Show, createMemo, createResource, createSignal, onMount, type Component } from "solid-js"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import { HYPERCODE_PURCHASE_URL, hypercodeBridge } from "./hypercode-bridge"
import { gatewayBalanceText, useHypercodeAccount } from "./hypercode-account"

export const HypercodeLicenseSettings: Component = () => {
  const language = useLanguage()
  const api = hypercodeBridge()
  const account = useHypercodeAccount()
  const available = typeof window !== "undefined" && !!api?.license

  const [status, { refetch }] = createResource(
    () => available,
    () => api?.license?.getStatus().catch(() => undefined),
  )

  const [keyInput, setKeyInput] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  onMount(() => {
    if (api?.gateway?.balance) void account.refreshBalance(true)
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
    await account.connect()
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

    if (s.hasKey && s.keySuffix) return `•••${s.keySuffix}`

    return ""
  })

  const gatewayDetail = createMemo(() => {
    const code = account.pairingCode()

    if (code && account.action() === "connecting") {
      return language.t("settings.hypercode.gateway.pairingCode", { code })
    }

    const statusText = gatewayBalanceText(account.balance(), language)

    return account.message() ?? statusText ?? language.t("settings.hypercode.gateway.description")
  })

  const gatewayFunded = () => account.balance()?.status === "funded"

  const gatewayNeedsAttention = () => {
    const status = account.balance()?.status

    return status === "unfunded" || status === "invalid" || status === "unconfigured" || !status
  }

  const connectLabel = createMemo(() => {
    if (account.action() === "connecting") return language.t("settings.hypercode.gateway.waiting")

    return gatewayFunded()
      ? language.t("settings.hypercode.gateway.reconnect")
      : language.t("settings.hypercode.gateway.connect")
  })

  const topUpLabel = createMemo(() => {
    const current = account.action()

    if (current === "waiting") return language.t("settings.hypercode.topUpWaiting")

    if (current === "done") return language.t("settings.hypercode.topUpDone")

    return language.t("settings.hypercode.topUp")
  })

  return (
    <Show when={available || !!api?.gateway}>
      <div class="settings-section">
        <h3 class="settings-section-title">{language.t("settings.hypercode.section")}</h3>
        <SettingsList>
          <Show when={available}>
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
          </Show>

          <Show when={!!api?.gateway}>
            <SettingsRow title={language.t("settings.hypercode.gateway.title")} description={gatewayDetail()}>
              <div class="flex flex-wrap items-center justify-end gap-2">
                <Show when={account.action() === "connecting" || account.action() === "waiting"}>
                  <Button
                    size="small"
                    variant="ghost-muted"
                    data-action="settings-gateway-cancel"
                    onClick={() => void account.cancel()}
                  >
                    {language.t("settings.hypercode.gateway.cancel")}
                  </Button>
                </Show>
                <Button
                  size="small"
                  variant={gatewayNeedsAttention() ? "neutral" : "contrast"}
                  data-action="settings-gateway-topup"
                  disabled={account.action() === "waiting" || account.action() === "connecting"}
                  onClick={() => void account.startTopUp()}
                >
                  {topUpLabel()}
                </Button>
                <Button
                  class="shrink-0 whitespace-nowrap"
                  variant={gatewayNeedsAttention() ? "contrast" : "neutral"}
                  data-action="settings-gateway-connect"
                  disabled={account.action() === "connecting" || account.action() === "waiting"}
                  onClick={() => void connectGateway()}
                >
                  {connectLabel()}
                </Button>
              </div>
            </SettingsRow>
          </Show>
        </SettingsList>
      </div>
    </Show>
  )
}
