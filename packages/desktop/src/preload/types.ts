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
  | { status: "connected" }
  | { status: "expired" }
  | { status: "cancelled"; reason: string }

export type HypercodeGatewayBalance =
  | { status: "funded" }
  | { status: "unfunded" }
  | { status: "unconfigured" }
  | { status: "unreachable" }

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
    balance(): Promise<HypercodeGatewayBalance>
  }
  openExternal(url: string): Promise<void>
}
