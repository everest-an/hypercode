import { expect, test } from "bun:test"
import { isCollidingDevShortcut, resolveIdentity } from "./identity"

test.each([
  {
    channel: "dev",
    packaged: true,
    appName: "HyperCode Dev",
    appID: "ai.awareliquid.hypercode.dev",
    appUserModelID: "ai.awareliquid.hypercode.dev",
  },
  {
    channel: "beta",
    packaged: true,
    appName: "HyperCode Beta",
    appID: "ai.awareliquid.hypercode.beta",
    appUserModelID: "ai.awareliquid.hypercode.beta",
  },
  {
    channel: "prod",
    packaged: true,
    appName: "HyperCode",
    appID: "ai.awareliquid.hypercode",
    appUserModelID: "ai.awareliquid.hypercode",
  },
  {
    channel: "local",
    packaged: false,
    appName: "HyperCode Dev",
    appID: "ai.awareliquid.hypercode.dev",
    appUserModelID: "ai.awareliquid.hypercode.local",
  },
  {
    channel: "dev",
    packaged: false,
    appName: "HyperCode Dev",
    appID: "ai.awareliquid.hypercode.dev",
    appUserModelID: "ai.awareliquid.hypercode.local",
  },
] as const)(
  "identity for $channel (packaged=$packaged) isolates unpackaged AUMID from installed channels",
  ({ channel, packaged, appName, appID, appUserModelID }) => {
    expect(resolveIdentity(channel, packaged)).toEqual({ appName, appID, appUserModelID })
  },
)

const installedExe = "C:\\Users\\user\\AppData\\Local\\Programs\\ai.awareliquid.hypercode.dev\\HyperCode Dev.exe"

const devElectron = "D:\\repo\\node_modules\\electron\\dist\\electron.exe"

test.each([
  {
    name: "unpackaged Electron.lnk claiming the installed dev AUMID",
    shortcut: { appUserModelId: "ai.awareliquid.hypercode.dev", target: devElectron },
    expected: true,
  },
  {
    name: "case-insensitive AUMID match",
    shortcut: { appUserModelId: "AI.AwareLiquid.HyperCode.Dev", target: devElectron },
    expected: true,
  },
  {
    name: "unpackaged Electron.lnk with the isolated local AUMID",
    shortcut: { appUserModelId: "ai.awareliquid.hypercode.local", target: devElectron },
    expected: false,
  },
  {
    name: "unrelated app shortcut",
    shortcut: { appUserModelId: "com.example.other", target: devElectron },
    expected: false,
  },
  {
    name: "shortcut without an AUMID",
    shortcut: { target: devElectron },
    expected: false,
  },
  {
    name: "shortcut targeting the installed executable itself",
    shortcut: { appUserModelId: "ai.awareliquid.hypercode.dev", target: installedExe.toLowerCase() },
    expected: false,
  },
])("isCollidingDevShortcut returns $expected for $name", ({ shortcut, expected }) => {
  expect(isCollidingDevShortcut(shortcut, "ai.awareliquid.hypercode.dev", installedExe)).toBe(expected)
})
