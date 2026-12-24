import type { StorageSnapshot, WindowSnapshot } from "../shared/ipc-transport"
import type { WindowBootstrap } from "../shared/window-bootstrap"

export type HypercodeLicenseStatus = {
  decision:
    | { mode: "licensed"; plan: string; expiresAt: string | null }
    | { mode: "trial"; daysLeft: number }
    | { mode: "expired" }
  hasKey: boolean
  machineId: string
  keySuffix: string | null
  verifyKind: string
  verifyError: string | null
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

export type ElectronNative = {
  windowID: string
  bootstrap: WindowBootstrap
  storageSnapshot: Promise<StorageSnapshot>
  plugins: Promise<WindowSnapshot["plugins"]>
  getPathForFile(file: File): string
  license: {
    getStatus(): Promise<HypercodeLicenseStatus>
    activate(key: string): Promise<HypercodeLicenseStatus>
    clear(): Promise<HypercodeLicenseStatus>
  }
  gateway: {
    connect(): Promise<HypercodeGatewayResult>
    cancel(): Promise<{ cancelled: boolean }>
    balance(options?: { detail?: boolean }): Promise<HypercodeGatewayBalance>
    onCode(listener: (code: HypercodePairingCode) => void): () => void
  }
  openExternal(url: string): Promise<void>
}
