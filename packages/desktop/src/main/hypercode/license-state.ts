import { getStore } from "../storage/store"
import {
  decideLicense,
  generateMachineId,
  parseVerifyResponse,
  signTrialState,
  trialDaysLeft,
  verifyTrialState,
  type LicenseDecision,
  type VerifyResult,
} from "./license"

export type LicenseStatus = {
  decision: LicenseDecision
  hasKey: boolean
  machineId: string
  keySuffix: string | null
  verifyKind: VerifyResult["kind"]
  verifyError: string | null
  needsAttention: boolean
}

const VERIFY_BASE_URL = "https://awareliquid.ai/billing"
const VERIFY_TIMEOUT_MS = 8000
const TRIAL_TAMPERED_AT = new Date(0)

const MACHINE_ID_KEY = "licenseMachineId"
const TRIAL_START_KEY = "licenseTrialStart"
const LICENSE_KEY_KEY = "licenseKey"

function store() {
  return getStore()
}

function getOrCreateMachineId(): string {
  const existing = store().get(MACHINE_ID_KEY)
  if (typeof existing === "string" && existing.length > 0) return existing
  const id = generateMachineId()
  store().set(MACHINE_ID_KEY, id)
  return id
}

function writeTrialStart(start: Date) {
  const value = start.toISOString()
  store().set(TRIAL_START_KEY, JSON.stringify({ v: value, sig: signTrialState(value) }))
}

function readTrialStart(): { start: Date; tampered: boolean } {
  const raw = store().get(TRIAL_START_KEY)
  if (typeof raw !== "string" || raw.length === 0) {
    const start = new Date()
    writeTrialStart(start)
    return { start, tampered: false }
  }
  if (!raw.startsWith("{")) {
    const legacy = new Date(raw)
    const start = Number.isNaN(legacy.getTime()) ? new Date() : legacy
    writeTrialStart(start)
    return { start, tampered: false }
  }
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; sig?: unknown }
    if (typeof parsed.v === "string" && typeof parsed.sig === "string" && verifyTrialState(parsed.v, parsed.sig)) {
      const d = new Date(parsed.v)
      if (!Number.isNaN(d.getTime())) return { start: d, tampered: false }
    }
  } catch {}
  return { start: TRIAL_TAMPERED_AT, tampered: true }
}

function getOrCreateTrialStart(): Date {
  const { start, tampered } = readTrialStart()
  if (tampered) console.warn("license trial state failed integrity check - treating trial as expired")
  return start
}

function getKey(): string | null {
  const raw = store().get(LICENSE_KEY_KEY)
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null
}

function persistKey(key: string | null) {
  if (key) store().set(LICENSE_KEY_KEY, key.trim())
  else store().delete(LICENSE_KEY_KEY)
}

async function verifyOnServer(key: string, machineId: string): Promise<VerifyResult> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS)
    try {
      const res = await fetch(`${VERIFY_BASE_URL}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ license_key: key, machine_id: machineId }),
        signal: controller.signal,
      })
      return await parseVerifyResponse(res)
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return { kind: "unreachable" }
  }
}

export function getLocalLicenseStatus(now: Date = new Date()): Omit<LicenseStatus, "verifyKind" | "verifyError" | "needsAttention"> {
  const machineId = getOrCreateMachineId()
  const trialStart = getOrCreateTrialStart()
  const key = getKey()
  const decision = decideLicense({
    now,
    trialStartedAt: trialStart,
    hasKey: key !== null,
    verify: { kind: "not-tried" },
  })
  return { decision, hasKey: key !== null, machineId, keySuffix: key ? key.slice(-4) : null }
}

export async function getLicenseStatus(now: Date = new Date()): Promise<LicenseStatus> {
  const machineId = getOrCreateMachineId()
  const trialStart = getOrCreateTrialStart()
  const key = getKey()
  const hasKey = key !== null
  const keySuffix = key ? key.slice(-4) : null
  let verify: VerifyResult = { kind: "not-tried" }
  let verifyError: string | null = null
  if (hasKey && key) {
    verify = await verifyOnServer(key, machineId)
    if (verify.kind === "unreachable") verifyError = "network"
    if (verify.kind === "unconfigured") verifyError = "not-configured"
  }
  const decision = decideLicense({ now, trialStartedAt: trialStart, hasKey, verify })
  const left = trialDaysLeft(now, trialStart)
  const needsAttention =
    decision.mode === "expired" || (decision.mode === "trial" && left <= 2 && verify.kind === "not-tried")
  return { decision, hasKey, machineId, keySuffix, verifyKind: verify.kind, verifyError, needsAttention }
}

export async function activateLicenseKey(key: string, now: Date = new Date()): Promise<LicenseStatus> {
  persistKey(key)
  return getLicenseStatus(now)
}

export async function clearLicenseKey(now: Date = new Date()): Promise<LicenseStatus> {
  persistKey(null)
  return getLicenseStatus(now)
}
