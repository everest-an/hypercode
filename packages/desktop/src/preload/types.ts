import type { DesktopMenuAction } from "@opencode-ai/app/desktop-menu"
import type { WslServersPlatform } from "@opencode-ai/app/wsl/types"
import type { UpdaterState } from "@opencode-ai/app/updater"
import type { PluginUpdaterState } from "@opencode-ai/app/plugin-updater"
import type { SetupState } from "@opencode-ai/app/setup-progress"
import type { DesktopNativeBundle } from "@opencode-ai/app/i18n/desktop-native"
export type {
  WslDistroProbe,
  WslInstalledDistro,
  WslJob,
  WslOnlineDistro,
  WslOpencodeCheck,
  WslRuntimeCheck,
  WslServerConfig,
  WslServerItem,
  WslServerRuntime,
  WslServersEvent,
  WslServersState,
} from "@opencode-ai/app/wsl/types"

export type ServerReadyData = {
  url: string
  username: string | null
  password: string | null
}

export type WslServersAPI = WslServersPlatform
export type UpdaterAPI = {
  subscribe: (cb: (state: UpdaterState) => void) => Promise<() => void>
  check: () => Promise<UpdaterState>
  install: () => Promise<void>
}

export type PluginUpdaterAPI = {
  subscribe: (cb: (state: PluginUpdaterState) => void) => Promise<() => void>
  check: () => Promise<PluginUpdaterState>
  install: () => Promise<PluginUpdaterState>
  revert: () => Promise<PluginUpdaterState>
}

/** First-run payload preparation. Subscribing replays the current state — see main/setup-progress.ts. */
export type SetupProgressAPI = {
  subscribe: (cb: (state: SetupState) => void) => Promise<() => void>
}

export type LinuxDisplayBackend = "wayland" | "auto"
export type TitlebarTheme = {
  mode: "light" | "dark"
  scheme?: "system" | "light" | "dark"
}
export type FatalRendererError = {
  error: string
  url: string
  version?: string
  platform: string
  os?: string
}

/**
 * HyperCode 订阅许可证决策(与 main/license.ts 决策模型对应)。
 *   licensed → 有效 key 校验通过, 含套餐与到期时间;
 *   trial    → 试用期(可剩负天, 表示后端不可达/未配置时的宽限, 由 UI 提示);
 *   expired  → 试用已过且校验明确失败。
 */
export type LicenseDecision =
  | { mode: "licensed"; plan: string; expiresAt: string | null }
  | { mode: "trial"; daysLeft: number }
  | { mode: "expired" }

/** 与 main/license.ts VerifyResult 对应, 渲染层用于展示错误/引导。 */
export type LicenseVerifyKind =
  | "valid"
  | "invalid"
  | "not-active"
  | "unconfigured"
  | "unreachable"
  | "not-tried"

export type LicenseStatus = {
  decision: LicenseDecision
  hasKey: boolean
  machineId: string
  keySuffix: string | null
  verifyKind: LicenseVerifyKind
  verifyError: string | null
  /** 渲染层是否该显示"订阅引导"(试用剩余 <= 2 天或已过期)。 */
  needsAttention: boolean
}

/**
 * Outcome of the gateway pairing flow (main/gateway-connect.ts).
 *
 * `cancelled` covers both "the user never approved in time" and "approved, but the key could not be
 * stored" — the second reason is reported through `reason` so a retry does not silently mint another key.
 */
export type GatewayConnectResult =
  | { status: "connected" }
  | { status: "expired" }
  | { status: "cancelled"; reason: string }

export type ElectronAPI = {
  /** True for the Mac App Store build (electron-builder mas target); the renderer hides purchase entry points. */
  mas: boolean
  killSidecar: () => Promise<void>
  installCli: () => Promise<string>
  awaitInitialization: () => Promise<ServerReadyData>
  wslServers: WslServersAPI
  updater: UpdaterAPI
  pluginUpdater: PluginUpdaterAPI
  setupProgress: SetupProgressAPI
  consumeInitialDeepLinks: () => Promise<string[]>
  getDefaultServerUrl: () => Promise<string | null>
  setDefaultServerUrl: (url: string | null) => Promise<void>
  isFirstLaunchOnboardingPending: () => Promise<boolean>
  finishFirstLaunchOnboarding: (createDefaultProject: boolean) => Promise<string | null>
  isOldLayoutEligible: () => Promise<boolean>
  getDisplayBackend: () => Promise<LinuxDisplayBackend | null>
  setDisplayBackend: (backend: LinuxDisplayBackend | null) => Promise<void>
  licenseGetStatus: () => Promise<LicenseStatus>
  licenseActivate: (key: string) => Promise<LicenseStatus>
  licenseClear: () => Promise<LicenseStatus>
  /**
   * Pairs this install with the user's trust3 account: opens the approval page and stores the API key the
   * site hands back. Shape must stay in sync with `ConnectResult` in main/gateway-connect.ts.
   */
  gatewayConnect: () => Promise<GatewayConnectResult>
  checkAppExists: (appName: string) => Promise<boolean>
  resolveAppPath: (appName: string) => Promise<string | null>
  storeGet: (name: string, key: string) => Promise<string | null>
  storeSet: (name: string, key: string, value: string) => Promise<void>
  storeDelete: (name: string, key: string) => Promise<void>
  storeClear: (name: string) => Promise<void>
  storeKeys: (name: string) => Promise<string[]>
  storeLength: (name: string) => Promise<number>
  draftGet: (key: string) => Promise<string | null>
  draftSet: (key: string, value: string) => Promise<void>
  draftDelete: (key: string) => Promise<void>
  draftBlobPut: (data: ArrayBuffer) => Promise<string>
  draftBlobGet: (id: string) => Promise<ArrayBuffer | null>

  getWindowID: () => Promise<string>
  onMenuCommand: (cb: (id: string) => void) => () => void
  onDeepLink: (cb: (urls: string[]) => void) => () => void

  openDirectoryPicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
  }) => Promise<string | string[] | null>
  openFilePicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
    extensions?: string[]
  }) => Promise<{ token: string; files: { path: string; name: string; size: number }[] } | null>
  readPickedFile: (token: string, path: string) => Promise<ArrayBuffer>
  releasePickedFiles: (token: string) => Promise<void>
  getPathForFile: (file: File) => string
  saveFilePicker: (opts?: { title?: string; defaultPath?: string }) => Promise<string | null>
  openExternal: (url: string) => void
  openLocalFile: (url: string) => void
  openPath: (path: string, app?: string) => Promise<void>
  revealPath: (path: string) => Promise<boolean>
  vaultInit: (
    root: string,
  ) => Promise<{ ok: true; created: string[]; skipped: string[] } | { ok: false; error: string }>
  vaultSaveNote: (input: {
    root: string
    title: string
    content: string
    source?: string
    tags?: string[]
    date?: string
  }) => Promise<{ ok: true; path: string } | { ok: false; error: string }>
  readClipboardImage: () => Promise<{ buffer: ArrayBuffer; width: number; height: number } | null>
  getWindowFocused: () => Promise<boolean>
  getWindowFullscreen: () => Promise<boolean>
  onWindowFullscreenChanged: (cb: (fullscreen: boolean) => void) => () => void
  setWindowFocus: () => Promise<void>
  showWindow: () => Promise<void>
  relaunch: () => void
  getZoomFactor: () => Promise<number>
  setZoomFactor: (factor: number) => Promise<void>
  getPinchZoomEnabled: () => Promise<boolean>
  setPinchZoomEnabled: (enabled: boolean) => Promise<void>
  onPinchZoomEnabledChanged: (cb: (enabled: boolean) => void) => () => void
  onZoomFactorChanged: (cb: (factor: number) => void) => () => void
  setTitlebar: (theme: TitlebarTheme) => Promise<void>
  runDesktopMenuAction: (action: DesktopMenuAction) => Promise<void>
  setBackgroundColor: (color: string) => Promise<void>
  exportDebugLogs: () => Promise<string>
  setForceFocus: (enabled: boolean) => Promise<void>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void>
  setNativeTranslations: (bundle: DesktopNativeBundle) => Promise<void>
}
