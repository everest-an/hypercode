export const HYPERCODE_PURCHASE_URL = "https://www.trust3.pro/purchase"

export type HypercodeLicenseStatus = {
  decision:
    | { mode: "licensed"; plan: string; expiresAt: string | null }
    | { mode: "trial"; daysLeft: number }
    | { mode: "expired" }
  hasKey: boolean
  keySuffix: string | null
  needsAttention: boolean
}

export type HypercodeGatewayResult =
  | { status: "connected"; apiKey: string }
  | { status: "expired" }
  | { status: "cancelled"; reason: string }

export type HypercodePairingCode = {
  userCode: string
  expiresIn: number
}

export type HypercodeGatewayBalance = {
  status: "funded" | "unfunded" | "unconfigured" | "unreachable" | "invalid"
  balance?: number
  remaining?: number
  unit?: string
  low?: boolean
  mode?: string
  planName?: string
  quota?: {
    limit?: number
    used?: number
    remaining?: number
    unit?: string
  }
  subscription?: {
    dailyUsageUsd?: number
    weeklyUsageUsd?: number
    monthlyUsageUsd?: number
    dailyLimitUsd?: number
    weeklyLimitUsd?: number
    monthlyLimitUsd?: number
    expiresAt?: string
  }
}

export type HypercodeDesktopBridge = {
  license?: {
    getStatus(): Promise<HypercodeLicenseStatus>
    activate(key: string): Promise<HypercodeLicenseStatus>
    clear(): Promise<HypercodeLicenseStatus>
  }
  gateway?: {
    connect(): Promise<HypercodeGatewayResult>
    cancel?(): Promise<{ cancelled: boolean }>
    balance?(options?: { detail?: boolean }): Promise<HypercodeGatewayBalance>
    onCode?(listener: (code: HypercodePairingCode) => void): () => void
  }
  openExternal?: (url: string) => Promise<void>
}

export function hypercodeBridge(): HypercodeDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined

  // SAFETY: Desktop preload exposes this optional bridge on window; web builds leave it undefined.
  return (window as Window & { electron?: HypercodeDesktopBridge }).electron
}
