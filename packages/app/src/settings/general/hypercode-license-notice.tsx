import { Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { TextInput } from "@opencode/ui/text-input"
import { useLanguage } from "@/runtime/i18n/language"
import { HYPERCODE_PURCHASE_URL, hypercodeBridge, type HypercodeLicenseStatus } from "./hypercode-bridge"
import { gatewayBalanceText, useHypercodeAccount } from "./hypercode-account"

type LicenseNotice = { kind: "none" } | { kind: "expiring"; daysLeft: number } | { kind: "expired" }

function resolveLicenseNotice(status: HypercodeLicenseStatus | undefined): LicenseNotice {
  if (!status || !status.needsAttention) return { kind: "none" }

  if (status.decision.mode === "expired") return { kind: "expired" }

  if (status.decision.mode === "trial") {
    return status.decision.daysLeft > 0 ? { kind: "expiring", daysLeft: status.decision.daysLeft } : { kind: "expired" }
  }

  return { kind: "none" }
}

/** Trial-ending banner, launch dialog, and automatic top-up/reconnect prompts. Desktop only. */
export const HypercodeLicenseNotice: Component = () => {
  const api = hypercodeBridge()
  const language = useLanguage()
  const dialog = useDialog()
  const account = useHypercodeAccount()
  const [status, setStatus] = createSignal<HypercodeLicenseStatus | undefined>()
  const [dismissed, setDismissed] = createSignal(false)
  const [balanceDismissed, setBalanceDismissed] = createSignal(false)
  const notice = createMemo(() => resolveLicenseNotice(status()))
  const enabled = () => typeof window !== "undefined" && !!api?.license
  const balanceEnabled = () => typeof window !== "undefined" && !!api?.gateway?.balance
  const balance = account.balance

  const refresh = () => {
    void api?.license
      ?.getStatus()
      .then(setStatus)
      .catch(() => undefined)
  }

  let licensePrompted = false
  const balancePrompted = new Set<string>()
  const promptTimers = new Set<ReturnType<typeof setTimeout>>()
  const schedule = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      promptTimers.delete(timer)
      fn()
    }, ms)
    promptTimers.add(timer)
  }

  createEffect(() => {
    const current = notice()

    if (!enabled() || current.kind !== "expired" || licensePrompted) return
    licensePrompted = true
    const show = (attempt = 0) => {
      if (!enabled() || notice().kind !== "expired") return
      if (dialog.active) {
        if (attempt < 30) schedule(() => show(attempt + 1), 1_000)
        return
      }
      void dialog.show(() => <DialogLicenseNotice onLicensed={refresh} />)
    }
    schedule(show, 600)
  })

  createEffect(() => {
    const current = balance()

    if (!balanceEnabled() || notice().kind !== "none" || !current) return

    if (current.status !== "unfunded" && current.status !== "invalid") return

    if (balancePrompted.has(current.status)) return
    balancePrompted.add(current.status)
    const kind = current.status
    const show = (attempt = 0) => {
      if (!balanceEnabled() || notice().kind !== "none" || balance()?.status !== kind) {
        balancePrompted.delete(kind)
        return
      }
      if (dialog.active) {
        if (attempt < 30) schedule(() => show(attempt + 1), 1_000)
        return
      }
      void dialog.show(() => <DialogGatewayNotice kind={kind} />)
    }
    schedule(show, 800)
  })

  onMount(() => {
    if (enabled()) refresh()

    if (balanceEnabled()) void account.refreshBalance(true)
    const interval = setInterval(() => void account.refreshBalanceIfStale(), 30_000)

    const onFocus = () => {
      if (balanceEnabled()) void account.refreshBalance(true)
    }

    window.addEventListener("focus", onFocus)
    onCleanup(() => {
      clearInterval(interval)
      promptTimers.forEach(clearTimeout)
      promptTimers.clear()
      window.removeEventListener("focus", onFocus)
    })
  })

  const bannerText = createMemo(() => {
    const current = notice()

    if (current.kind === "expiring") return language.t("license.notice.banner.expiring", { days: current.daysLeft })

    if (current.kind === "expired") return language.t("license.notice.banner.expired")

    return ""
  })

  const balanceBannerText = createMemo(() => {
    const current = balance()

    if (!current) return undefined

    if (current.status === "funded" && current.low) {
      const remaining = current.remaining ?? current.balance ?? 0

      return language.t("license.balance.low", {
        remaining: new Intl.NumberFormat(language.locale(), { maximumFractionDigits: 2 }).format(remaining),
        unit: current.unit ?? "USD",
      })
    }

    if (current.status === "unfunded") return language.t("license.balance.empty")

    if (current.status === "invalid") return language.t("license.balance.invalid")

    return undefined
  })

  const balanceActionLabel = createMemo(() => {
    if (balance()?.status === "invalid") return language.t("settings.hypercode.gateway.reconnect")

    if (account.action() === "waiting") return language.t("settings.hypercode.topUpWaiting")

    if (account.action() === "done") return language.t("settings.hypercode.topUpDone")

    if (account.action() === "connecting") return language.t("settings.hypercode.gateway.waiting")

    return language.t("settings.hypercode.topUp")
  })

  const balanceAction = () => {
    if (balance()?.status === "invalid") void account.connect()
    else void account.startTopUp()
  }

  const gatewayBusy = () => account.action() === "connecting" || account.action() === "waiting"

  const waitingBannerText = createMemo(() => {
    if (account.action() === "waiting") return language.t("license.gateway.topUpBanner")

    const code = account.pairingCode()

    if (account.action() === "connecting" && code) {
      return language.t("license.gateway.pairingBanner", { code })
    }

    return undefined
  })

  return (
    <>
      <Show when={!!waitingBannerText()}>
        <div
          data-floating-overlay
          role="status"
          class="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-border-weak-base bg-surface-raised-base px-4 py-2.5 shadow-lg"
        >
          <span class="text-12-regular whitespace-nowrap text-text-strong">{waitingBannerText()}</span>
          <Button size="small" variant="contrast" onClick={() => void account.cancel()}>
            {language.t("settings.hypercode.gateway.cancel")}
          </Button>
        </div>
      </Show>
      <Show when={enabled() && notice().kind !== "none" && !dismissed() && !gatewayBusy()}>
        <div
          data-floating-overlay
          role="status"
          class="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-border-weak-base bg-surface-raised-base px-4 py-2.5 shadow-lg"
        >
          <span class="text-12-regular whitespace-nowrap text-text-strong">{bannerText()}</span>
          <Button size="small" variant="contrast" onClick={() => void api?.openExternal?.(HYPERCODE_PURCHASE_URL)}>
            {language.t("license.notice.subscribe")}
          </Button>
          <button
            type="button"
            aria-label={language.t("license.notice.dismiss")}
            class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-weak hover:bg-surface-raised-base-hover"
            onClick={() => setDismissed(true)}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <path
                d="M12.4446 3.55469L3.55566 12.4436M3.55566 3.55469L12.4446 12.4436"
                stroke="currentColor"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        </div>
      </Show>
      <Show
        when={
          balanceEnabled() && notice().kind === "none" && !gatewayBusy() && !!balanceBannerText() && !balanceDismissed()
        }
      >
        <div
          data-floating-overlay
          role="status"
          class="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-border-weak-base bg-surface-raised-base px-4 py-2.5 shadow-lg"
        >
          <span class="text-12-regular whitespace-nowrap text-text-strong">{balanceBannerText()}</span>
          <Button
            size="small"
            variant="contrast"
            disabled={account.action() === "connecting" || account.action() === "waiting"}
            onClick={balanceAction}
          >
            {balanceActionLabel()}
          </Button>
          <button
            type="button"
            aria-label={language.t("license.notice.dismiss")}
            class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-weak hover:bg-surface-raised-base-hover"
            onClick={() => setBalanceDismissed(true)}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <path
                d="M12.4446 3.55469L3.55566 12.4436M3.55566 3.55469L12.4446 12.4436"
                stroke="currentColor"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        </div>
      </Show>
    </>
  )
}

const DialogGatewayNotice: Component<{ kind: "unfunded" | "invalid" }> = (props) => {
  const language = useLanguage()
  const dialog = useDialog()
  const account = useHypercodeAccount()

  const reconnect = () => {
    dialog.close()
    void account.connect()
  }

  const topUp = () => {
    dialog.close()
    void account.startTopUp()
  }

  return (
    <Dialog fit class="w-[min(calc(100vw-40px),480px)]">
      <DialogHeader hideClose>
        <DialogTitleGroup
          title={language.t(
            props.kind === "invalid" ? "license.balance.dialog.invalidTitle" : "license.balance.dialog.title",
          )}
        />
      </DialogHeader>
      <DialogBody class="flex w-full min-w-0 flex-col gap-3 px-4 pb-2">
        <span class="text-14-regular text-text-base">
          {language.t(props.kind === "invalid" ? "license.balance.dialog.invalidBody" : "license.balance.dialog.body")}
        </span>
        <Show when={props.kind === "unfunded" ? gatewayBalanceText(account.balance(), language) : undefined}>
          {(text) => <span class="text-12-regular text-text-muted">{text()}</span>}
        </Show>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost-muted" onClick={() => dialog.close()}>
          {language.t("license.notice.dialog.later")}
        </Button>
        <Show when={props.kind === "unfunded"}>
          <Button variant="neutral" onClick={reconnect}>
            {language.t("settings.hypercode.gateway.reconnect")}
          </Button>
          <Button variant="contrast" onClick={topUp}>
            {language.t("settings.hypercode.topUp")}
          </Button>
        </Show>
        <Show when={props.kind === "invalid"}>
          <Button variant="neutral" onClick={topUp}>
            {language.t("settings.hypercode.topUp")}
          </Button>
          <Button variant="contrast" onClick={reconnect}>
            {language.t("settings.hypercode.gateway.reconnect")}
          </Button>
        </Show>
      </DialogFooter>
    </Dialog>
  )
}

const DialogLicenseNotice: Component<{ onLicensed?: () => void }> = (props) => {
  const api = hypercodeBridge()
  const dialog = useDialog()
  const language = useLanguage()
  const [view, setView] = createSignal<"main" | "activate">("main")
  const [key, setKey] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const subscribe = () => {
    void api?.openExternal?.(HYPERCODE_PURCHASE_URL)
    dialog.close()
  }

  const activate = async () => {
    const value = key().trim()

    if (!api?.license || !value || busy()) return
    setBusy(true)
    setError(null)

    try {
      const next = await api.license.activate(value)

      if (next.decision.mode === "licensed") {
        props.onLicensed?.()
        dialog.close()
      } else {
        setError(language.t("settings.hypercode.activate.error"))
      }
    } catch {
      setError(language.t("settings.hypercode.activate.error"))
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.isComposing) return
    event.preventDefault()
    void activate()
  }

  return (
    <Dialog fit class="w-[min(calc(100vw-40px),480px)]">
      <DialogHeader hideClose>
        <DialogTitleGroup title={language.t("license.notice.dialog.title")} />
      </DialogHeader>
      <DialogBody class="flex w-full min-w-0 flex-col gap-4 px-4 pb-2">
        <Show
          when={view() === "main"}
          fallback={
            <div class="flex w-full min-w-0 flex-col gap-2">
              <label class="text-12-regular text-text-base">{language.t("settings.hypercode.key.title")}</label>
              <TextInput
                type="text"
                appearance="large"
                class="!w-full self-stretch"
                value={key()}
                placeholder={language.t("settings.hypercode.key.placeholder")}
                invalid={Boolean(error())}
                disabled={busy()}
                autofocus
                onInput={(event) => setKey(event.currentTarget.value)}
                onKeyDown={onKeyDown}
              />
              <Show when={error()}>
                <span role="alert" class="text-12-regular text-text-danger-base">
                  {error()}
                </span>
              </Show>
            </div>
          }
        >
          <span class="text-14-regular text-text-base">{language.t("license.notice.dialog.body")}</span>
        </Show>
      </DialogBody>
      <DialogFooter>
        <Show when={view() === "main"}>
          <Button variant="ghost-muted" onClick={() => dialog.close()}>
            {language.t("license.notice.dialog.later")}
          </Button>
          <Button variant="neutral" onClick={() => setView("activate")}>
            {language.t("license.notice.dialog.activate")}
          </Button>
          <Button variant="contrast" onClick={subscribe}>
            {language.t("license.notice.dialog.subscribe")}
          </Button>
        </Show>
        <Show when={view() === "activate"}>
          <Button variant="ghost-muted" onClick={() => dialog.close()}>
            {language.t("license.notice.dialog.later")}
          </Button>
          <Button variant="contrast" disabled={!key().trim() || busy()} onClick={() => void activate()}>
            {language.t("settings.hypercode.activate")}
          </Button>
        </Show>
      </DialogFooter>
    </Dialog>
  )
}
