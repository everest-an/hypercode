import { useWorkspaceLocation } from "@/workspaces/location"
import { Persist, persisted } from "@/runtime/persistence/storage"
import type { SessionStepFailed } from "@opencode/client/promise"
import { onCleanup } from "solid-js"
import { Schema } from "effect"
import { Persistence } from "@/runtime/persistence/schema"
import { useSessionLayout } from "./session-layout"
import { useDialog, useI18n } from "@opencode/ui/context"
import { DialogUsageExceeded } from "@/providers/connect/usage-exceeded"
import { GoUpsellHero } from "@/providers/connect/go-upsell-hero"
import { useLocal, type ModelSelection } from "@/providers/models/selection"
import { HYPERCODE_PURCHASE_URL } from "@/settings/general/hypercode-bridge"
import { useHypercodeAccount } from "@/settings/general/hypercode-account"

const GO_UPSELL_FREE_TIER_LAST_SEEN_AT = "go_upsell_last_seen_at"

const GO_UPSELL_FREE_TIER_DONT_SHOW = "go_upsell_dont_show"

const GO_UPSELL_WINDOW = 86_400_000 // 24 hrs

const QUOTA_EXCEEDED_WINDOW = 86_400_000 // 24 hrs

const TOP_UP_URL = HYPERCODE_PURCHASE_URL

const MAX_RETRY_AFTER_MS = 45 * 86_400_000

const CHATGPT_USAGE_LIMIT_WINDOW = 86_400_000 // 24 hrs

// When a usage limit resets, or undefined when the refusal's delay is missing or out of range.
export function limitResetAt(created: number, retryAfterMs: number | undefined) {
  if (
    retryAfterMs === undefined ||
    !Number.isFinite(retryAfterMs) ||
    retryAfterMs < 0 ||
    retryAfterMs > MAX_RETRY_AFTER_MS ||
    !Number.isFinite(created)
  )
    return undefined

  const at = created + retryAfterMs

  if (Number.isNaN(new Date(at).getTime())) return undefined

  return at
}

export function formatLimitReset(locale: string, created: number, retryAfterMs: number | undefined) {
  const at = limitResetAt(created, retryAfterMs)

  if (at === undefined) return undefined

  const now = Date.now()
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString() && at - now < GO_UPSELL_WINDOW

  return new Intl.DateTimeFormat(
    locale,
    sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" },
  ).format(at)
}

export const GoUpsellState = Persistence.struct({
  [GO_UPSELL_FREE_TIER_LAST_SEEN_AT]: Schema.NullOr(Schema.Finite),
  [GO_UPSELL_FREE_TIER_DONT_SHOW]: Schema.NullOr(Schema.Finite),
})

export const QuotaExceededState = Persistence.struct({
  lastSeenAt: Schema.NullOr(Schema.Finite),
  dontShow: Schema.NullOr(Schema.Finite),
})

export function useUsageExceededDialogs(input?: { selection?: () => ModelSelection | undefined; onDone?: () => void }) {
  const sdk = useWorkspaceLocation()
  const dialog = useDialog()
  const local = useLocal()
  const { params } = useSessionLayout()
  const { t, locale } = useI18n()
  const account = useHypercodeAccount()

  const [goUpsellState, setGoUpsellState, goUpsellInit, goUpsellReady] = persisted(
    Persist.global("go-upsell"),
    GoUpsellState,
    {
      [GO_UPSELL_FREE_TIER_LAST_SEEN_AT]: null,
      [GO_UPSELL_FREE_TIER_DONT_SHOW]: null,
    },
  )

  const [quotaState, setQuotaState, quotaInit, quotaReady] = persisted(
    Persist.global("quota-exceeded"),
    QuotaExceededState,
    {
      lastSeenAt: null,
      dontShow: null,
    },
  )

  const [chatgptUsageLimit, setChatGPTUsageLimit] = persisted(
    Persist.global("chatgpt-usage-limit"),
    Persistence.struct({ lastSeenAt: Schema.NullOr(Schema.Finite) }),
    { lastSeenAt: null },
  )

  const openConnect = (provider?: string) => {
    void import("@/providers/connect/dialog").then((x) => {
      const controller = x.useProviderConnectController()

      if (provider) controller.select(provider)
      void dialog.show(() => (
        <x.DialogConnectProvider
          directory={sdk().directory}
          controller={controller}
          standalone
          selection={input?.selection?.() ?? local.model}
          onDone={input?.onDone}
        />
      ))
    })
  }

  const showFreeLimitDialog = (evt: SessionStepFailed) => {
    if (evt.data.sessionID !== params.id || dialog.active) return
    const seen = goUpsellState[GO_UPSELL_FREE_TIER_LAST_SEEN_AT]

    if (seen && Date.now() - seen < GO_UPSELL_WINDOW) return

    if (goUpsellState[GO_UPSELL_FREE_TIER_DONT_SHOW]) return

    // Counted when shown, so dismissing with Escape or the backdrop also waits out the window.
    setGoUpsellState(GO_UPSELL_FREE_TIER_LAST_SEEN_AT, Date.now())

    const reset = formatLimitReset(locale(), evt.created, evt.data.error.retryAfterMs)

    dialog.show(() => (
      <DialogUsageExceeded
        title={t("dialog.usageExceeded.freeTier.title")}
        description={
          reset
            ? `${t("dialog.usageExceeded.freeTier.description")} ${t("dialog.usageExceeded.freeTier.reset", { time: reset })}`
            : t("dialog.usageExceeded.freeTier.description")
        }
        actionLabel={t("dialog.usageExceeded.freeTier.actionLabel")}
        link={TOP_UP_URL}
        hero={<GoUpsellHero />}
        onClose={(dontShowAgain) => {
          if (dontShowAgain) setGoUpsellState(GO_UPSELL_FREE_TIER_DONT_SHOW, Date.now())
          else openConnect()
        }}
      />
    ))
  }

  const currentProviderID = () =>
    input?.selection?.()?.current()?.provider.id ?? local.model.current()?.provider.id

  const isGateway = (providerID = currentProviderID()) =>
    providerID === "trust3" || providerID === "hypercode"

  const showQuotaDialog = (evt: SessionStepFailed) => {
    if (evt.data.sessionID !== params.id || dialog.active) return

    if (quotaState.dontShow) return
    const seen = quotaState.lastSeenAt

    if (seen && Date.now() - seen < QUOTA_EXCEEDED_WINDOW) return

    // Counted when shown, so dismissing with Escape or the backdrop also waits out the window.
    setQuotaState("lastSeenAt", Date.now())

    const gateway = isGateway()

    const quotaKeys = gateway
      ? ({
          title: "dialog.usageExceeded.quota.title",
          description: "dialog.usageExceeded.quota.descriptionSync",
          actionLabel: "dialog.usageExceeded.quota.actionLabel",
        } as const)
      : ({
          title: "dialog.usageExceeded.accountRateLimit.title",
          description: "dialog.usageExceeded.accountRateLimit.description",
          actionLabel: "dialog.usageExceeded.accountRateLimit.actionLabel",
        } as const)

    dialog.show(() => (
      <DialogUsageExceeded
        title={t(quotaKeys.title)}
        description={t(quotaKeys.description)}
        actionLabel={t(quotaKeys.actionLabel)}
        link={gateway ? TOP_UP_URL : "https://awareliquid.ai"}
        onAction={gateway ? () => void account.startTopUp() : undefined}
        secondaryActionLabel={gateway ? t("settings.hypercode.gateway.reconnect") : undefined}
        onSecondaryAction={gateway ? () => void account.connect() : undefined}
        configureKeyLabel={t("dialog.usageExceeded.configureKey")}
        onConfigureKey={() => openConnect("deepseek")}
        onClose={(dontShowAgain) => {
          if (dontShowAgain) setQuotaState("dontShow", Date.now())
        }}
      />
    ))
  }

  const showGatewayAuthDialog = (evt: SessionStepFailed) => {
    if (evt.data.sessionID !== params.id || dialog.active) return

    if (quotaState.dontShow) return
    const seen = quotaState.lastSeenAt

    if (seen && Date.now() - seen < QUOTA_EXCEEDED_WINDOW) return

    setQuotaState("lastSeenAt", Date.now())

    dialog.show(() => (
      <DialogUsageExceeded
        title={t("dialog.usageExceeded.auth.title")}
        description={t("dialog.usageExceeded.auth.description")}
        actionLabel={t("dialog.usageExceeded.auth.actionLabel")}
        onAction={() => void account.connect()}
        secondaryActionLabel={t("dialog.usageExceeded.quota.actionLabel")}
        onSecondaryAction={() => void account.startTopUp()}
        configureKeyLabel={t("dialog.usageExceeded.configureKey")}
        onConfigureKey={() => openConnect("deepseek")}
        onClose={(dontShowAgain) => {
          if (dontShowAgain) setQuotaState("dontShow", Date.now())
        }}
      />
    ))
  }

  const whenGoUpsellReady = (show: (evt: SessionStepFailed) => void, evt: SessionStepFailed) => {
    if (goUpsellReady()) show(evt)
    else if (goUpsellInit instanceof Promise) void goUpsellInit.then(() => show(evt))
  }

  const whenQuotaReady = (show: (evt: SessionStepFailed) => void, evt: SessionStepFailed) => {
    if (quotaReady()) show(evt)
    else if (quotaInit instanceof Promise) void quotaInit.then(() => show(evt))
  }

  onCleanup(
    sdk().event.on("session.step.failed", (evt) => {
      if (evt.data.sessionID !== params.id || dialog.active) return
      const error = evt.data.error

      if (error.type === "provider.free-limit") return whenGoUpsellReady(showFreeLimitDialog, evt)

      if (error.type === "provider.quota") return whenQuotaReady(showQuotaDialog, evt)

      if (error.type === "provider.auth" && isGateway()) return whenQuotaReady(showGatewayAuthDialog, evt)

      if (error.type !== "provider.chatgpt-limit" && error.type !== "provider.chatgpt-workspace-limit") return

      if (chatgptUsageLimit.lastSeenAt && Date.now() - chatgptUsageLimit.lastSeenAt < CHATGPT_USAGE_LIMIT_WINDOW) return

      void import("@/providers/connect/chatgpt-usage-limit").then((usage) => {
        if (dialog.active) return
        setChatGPTUsageLimit("lastSeenAt", Date.now())
        dialog.show(() => (
          <usage.DialogChatGPTUsageLimit workspace={error.type === "provider.chatgpt-workspace-limit"} />
        ))
      })
    }),
  )
}
