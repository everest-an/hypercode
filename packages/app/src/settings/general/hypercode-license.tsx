import { Show, createMemo, createResource, createSignal, type Component } from "solid-js"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
type HypercodeLicenseStatus = {
  decision:
    | { mode: "licensed"; plan: string; expiresAt: string | null }
    | { mode: "trial"; daysLeft: number }
    | { mode: "expired" }
  hasKey: boolean
  keySuffix: string | null
  needsAttention: boolean
}
type HypercodeGatewayResult =
  | { status: "connected" }
  | { status: "expired" }
  | { status: "cancelled"; reason: string }

const PURCHASE_URL = "https://www.trust3.pro/purchase"

type DesktopBridge = {
  license?: {
    getStatus(): Promise<HypercodeLicenseStatus>
    activate(key: string): Promise<HypercodeLicenseStatus>
    clear(): Promise<HypercodeLicenseStatus>
  }
  gateway?: {
    connect(): Promise<HypercodeGatewayResult>
  }
  openExternal?: (url: string) => Promise<void>
}

function bridge(): DesktopBridge | undefined {
  return (window as unknown as { electron?: DesktopBridge }).electron
}

export const HypercodeLicenseSettings: Component = () => {
  const zh = (typeof navigator !== "undefined" ? navigator.language : "").toLowerCase().startsWith("zh")
  const t = (en: string, zho: string) => (zh ? zho : en)
  const api = bridge()
  const available = typeof window !== "undefined" && !!api?.license

  const [status, { refetch }] = createResource(
    () => available,
    () => api?.license?.getStatus().catch(() => undefined),
  )
  const [keyInput, setKeyInput] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [gatewayBusy, setGatewayBusy] = createSignal(false)
  const [gatewayMessage, setGatewayMessage] = createSignal<string | null>(null)

  const activate = async () => {
    const key = keyInput().trim()
    if (!api?.license || !key || busy()) return
    setBusy(true)
    setError(null)
    try {
      const next = await api.license.activate(key)
      if (next.decision.mode === "licensed") setKeyInput("")
      else setError(t("That key could not be activated. Check it and try again.", "该密钥无法激活——请检查后重试"))
      await refetch()
    } catch {
      setError(t("That key could not be activated. Check it and try again.", "该密钥无法激活——请检查后重试"))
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
      const result = await api.gateway.connect()
      if (result.status === "connected") setGatewayMessage(t("Connected — this app can now use your account balance.", "已连接——本应用现在可以使用账号余额。"))
      else if (result.status === "expired") setGatewayMessage(t("The connection request expired. Please try again.", "连接请求已过期，请重试。"))
      else setGatewayMessage(t("Connection failed. Please try again.", "连接失败，请重试。"))
    } catch {
      setGatewayMessage(t("Connection failed. Please try again.", "连接失败，请重试。"))
    } finally {
      setGatewayBusy(false)
    }
  }

  const title = createMemo(() => {
    const s = status()
    if (!s) return t("Not activated", "未激活")
    if (s.decision.mode === "licensed") return t("HyperCode Pro active", "HyperCode Pro 已激活")
    if (s.decision.mode === "trial") {
      return s.decision.daysLeft > 0
        ? t(`${s.decision.daysLeft} days left in trial`, `试用剩余 ${s.decision.daysLeft} 天`)
        : t("Trial ended", "试用已结束")
    }
    return t("Subscription expired", "订阅已过期")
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

  return (
    <Show when={available}>
      <div class="settings-section">
        <h3 class="settings-section-title">{t("License", "许可证")}</h3>
        <SettingsList>
          <SettingsRow title={title()} description={detail()}>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <Button
                size="small"
                variant="neutral"
                onClick={() => void api?.openExternal?.(PURCHASE_URL)}
              >
                {t("Get HyperCode Pro", "获取 HyperCode Pro")}
              </Button>
              <Show when={status()?.hasKey}>
                <Button size="small" variant="ghost-muted" onClick={() => void clear()}>
                  {t("Remove license", "移除许可证")}
                </Button>
              </Show>
            </div>
          </SettingsRow>

          <Show when={status()?.decision.mode !== "licensed"}>
            <SettingsRow title={t("License key", "许可证密钥")} description="">
              <div class="flex w-full items-center justify-end gap-2 sm:w-auto">
                <div class="w-full sm:w-64">
                  <TextInput
                    data-action="settings-license-key-input"
                    type="text"
                    appearance="base"
                    value={keyInput()}
                    onInput={(event) => setKeyInput(event.currentTarget.value)}
                    placeholder="HC-XXXX-XXXX-XXXX-XXXX"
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
                  {t("Activate", "激活")}
                </Button>
              </div>
            </SettingsRow>
          </Show>

          <Show when={!!api?.gateway}>
            <SettingsRow
              title={t("Compute gateway", "算力通道")}
              description={
                gatewayMessage() ??
                t("Connect your HyperCode account so this app can use your balance without copying an API key.", "一键关联 HyperCode 账号，无需复制 API key 即可使用账号余额。")
              }
            >
              <div class="flex flex-wrap items-center justify-end gap-2">
                <Button
                  class="shrink-0 whitespace-nowrap"
                  variant="contrast"
                  data-action="settings-gateway-connect"
                  disabled={gatewayBusy()}
                  onClick={() => void connectGateway()}
                >
                  {gatewayBusy()
                    ? t("Waiting for browser confirmation...", "等待在浏览器中确认...")
                    : t("Connect with one click", "一键连接")}
                </Button>
                <Button size="small" variant="neutral" onClick={() => void api?.openExternal?.(PURCHASE_URL)}>
                  {t("Top up", "充值")}
                </Button>
              </div>
            </SettingsRow>
          </Show>
        </SettingsList>
      </div>
    </Show>
  )
}
