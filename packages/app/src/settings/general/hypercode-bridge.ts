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
  | { status: "connected" }
  | { status: "expired" }
  | { status: "cancelled"; reason: string }

export type HypercodeGatewayBalance =
  | { status: "funded" }
  | { status: "unfunded" }
  | { status: "unconfigured" }
  | { status: "unreachable" }

export type HypercodeDesktopBridge = {
  license?: {
    getStatus(): Promise<HypercodeLicenseStatus>
    activate(key: string): Promise<HypercodeLicenseStatus>
    clear(): Promise<HypercodeLicenseStatus>
  }
  gateway?: {
    connect(): Promise<HypercodeGatewayResult>
    balance?(): Promise<HypercodeGatewayBalance>
  }
  openExternal?: (url: string) => Promise<void>
}

export function hypercodeBridge(): HypercodeDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined
  return (window as unknown as { electron?: HypercodeDesktopBridge }).electron
}
