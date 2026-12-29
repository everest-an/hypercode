"use strict";

/**
 * Server-side Trust3 account, subscription and API-key sync for HyperCode Cloud.
 *
 * Uses Trust3's admin API with credentials from the provision service environment
 * (TRUST3_ADMIN_EMAIL / TRUST3_ADMIN_PASSWORD). Sync is best-effort: HyperCode
 * signup/login must keep working when Trust3 is unavailable. API keys are stored
 * only in HyperCode's root-only users.json and are never logged.
 */

const TIMEOUT_MS = 15000;
const KEY_NAME = "HyperCode Cloud";
const tokenCache = new Map();

function config() {
  const adminEmail = (process.env.TRUST3_ADMIN_EMAIL || "").trim();
  const adminPassword = process.env.TRUST3_ADMIN_PASSWORD || "";
  const paidGroups = (process.env.TRUST3_PAID_GROUP_IDS || "17,18")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
  return {
    base: (process.env.TRUST3_API_BASE || "https://api.trust3.pro").replace(/\/+$/, ""),
    adminEmail,
    adminPassword,
    enabled: process.env.TRUST3_SYNC !== "0" && Boolean(adminEmail && adminPassword),
    trialGroupId: Number(process.env.TRUST3_TRIAL_GROUP_ID || 16),
    paidGroupId: Number(process.env.TRUST3_PAID_GROUP_ID || 18),
    paidGroupIds: paidGroups.length ? paidGroups : [17, 18],
    trialDays: Math.max(1, Number(process.env.TRUST3_TRIAL_DAYS || 7)),
    keyName: process.env.TRUST3_KEY_NAME || KEY_NAME,
  };
}

function status() {
  const cfg = config();
  return { enabled: cfg.enabled, base: cfg.base, trialGroupId: cfg.trialGroupId, paidGroupId: cfg.paidGroupId };
}

async function httpJson(url, init = {}, timeoutMs = TIMEOUT_MS) {
  let response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`Trust3 request failed (${error && error.name === "TimeoutError" ? "timeout" : "network"})`);
  }
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = undefined;
  }
  return { response, body };
}

function envelopeError(label, result) {
  const code = result.body && typeof result.body === "object" ? result.body.code : undefined;
  const message =
    result.body && typeof result.body === "object"
      ? result.body.message || (result.body.error && (result.body.error.message || result.body.error.code))
      : undefined;
  return new Error(`${label} failed (HTTP ${result.response.status}${code !== undefined ? `, code ${code}` : ""}${message ? `: ${String(message).slice(0, 120)}` : ""})`);
}

function requireSuccess(label, result) {
  if (!result.response.ok || !result.body || result.body.code !== 0) throw envelopeError(label, result);
  return result.body.data;
}

async function adminApi(cfg, path, init = {}, retry = true) {
  const cacheKey = `${cfg.base}|${cfg.adminEmail}|${cfg.adminPassword}`;
  let cached = tokenCache.get(cacheKey);
  if (!cached || Date.now() >= cached.expiresAt) {
    const login = await httpJson(`${cfg.base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: cfg.adminEmail, password: cfg.adminPassword }),
    });
    const data = requireSuccess("Trust3 admin login", login);
    if (!data || typeof data.access_token !== "string" || !data.access_token) {
      throw new Error("Trust3 admin login returned no token");
    }
    const expiresIn = Number(data.expires_in || 3600);
    cached = {
      token: data.access_token,
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
    };
    tokenCache.set(cacheKey, cached);
  }
  const headers = { Authorization: `Bearer ${cached.token}`, ...(init.headers || {}) };
  const result = await httpJson(`${cfg.base}${path}`, { ...init, headers });
  if (result.response.status === 401 && retry) {
    tokenCache.delete(cacheKey);
    return adminApi(cfg, path, init, false);
  }
  return { data: requireSuccess(`Trust3 ${path.split("?")[0]}`, result), response: result.response };
}

async function adminGet(cfg, path) {
  return (await adminApi(cfg, path, { method: "GET" })).data;
}

async function adminPost(cfg, path, body) {
  return (
    await adminApi(cfg, path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })
  ).data;
}

async function adminPut(cfg, path, body) {
  return (
    await adminApi(cfg, path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })
  ).data;
}

async function adminDelete(cfg, path) {
  return (
    await adminApi(cfg, path, {
      method: "DELETE",
    })
  ).data;
}

function listFrom(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  if (data && Array.isArray(data.data)) return data.data;
  return [];
}

async function findUserByEmail(cfg, email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return undefined;
  const data = await adminGet(
    cfg,
    `/api/v1/admin/users?page=1&page_size=50&search=${encodeURIComponent(normalized)}`,
  );
  const items = listFrom(data);
  return items.find((item) => String(item && item.email || "").trim().toLowerCase() === normalized);
}

async function createUser(cfg, email, password) {
  const data = await adminPost(cfg, "/api/v1/admin/users", {
    email,
    password,
    username: email.split("@")[0].slice(0, 80),
    notes: "Created by HyperCode Cloud sync",
  });
  if (!data || !Number.isInteger(Number(data.id))) throw new Error("Trust3 user creation returned no id");
  return data;
}

async function getUserDetail(cfg, userId) {
  return adminGet(cfg, `/api/v1/admin/users/${userId}`);
}

async function listSubscriptions(cfg, userId) {
  const data = await adminGet(
    cfg,
    `/api/v1/admin/subscriptions?user_id=${encodeURIComponent(String(userId))}&page=1&page_size=50`,
  );
  return listFrom(data);
}

function activeSubscriptions(subscriptions) {
  const now = Date.now();
  return subscriptions.filter((item) => {
    if (!item || item.status !== "active") return false;
    const expires = Date.parse(String(item.expires_at || item.expiresAt || ""));
    return Number.isFinite(expires) && expires > now;
  });
}

async function ensureTrial(cfg, userId, subscriptions) {
  const subs = subscriptions || (await listSubscriptions(cfg, userId));
  const active = activeSubscriptions(subs);
  if (active.length) {
    return { assigned: false, subscription: active[0] };
  }
  const data = await adminPost(cfg, "/api/v1/admin/subscriptions/assign", {
    user_id: userId,
    group_id: cfg.trialGroupId,
    validity_days: cfg.trialDays,
    notes: "HyperCode Cloud signup trial",
  });
  return { assigned: true, subscription: data };
}

async function assignSubscription(cfg, userId, groupId, validityDays, notes) {
  return adminPost(cfg, "/api/v1/admin/subscriptions/assign", {
    user_id: userId,
    group_id: groupId,
    validity_days: validityDays,
    notes,
  });
}

async function extendSubscription(cfg, subscriptionId, days) {
  return adminPost(cfg, `/api/v1/admin/subscriptions/${subscriptionId}/extend`, { days });
}

async function userLogin(cfg, email, password) {
  const result = await httpJson(`${cfg.base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const data = requireSuccess("Trust3 user login", result);
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error("Trust3 user login returned no token");
  }
  return data.access_token;
}

async function userLogout(cfg, token) {
  if (!token) return;
  await httpJson(
    `${cfg.base}/api/v1/auth/logout`,
    { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    5000,
  ).catch(() => undefined);
}

async function createApiKey(cfg, email, password, groupId) {
  const token = await userLogin(cfg, email, password);
  try {
    const result = await httpJson(`${cfg.base}/api/v1/keys`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: cfg.keyName, group_id: groupId }),
    });
    const data = requireSuccess("Trust3 API key creation", result);
    if (!data || typeof data.key !== "string" || !data.key) throw new Error("Trust3 API key creation returned no key");
    return { keyId: data.id, apiKey: data.key, groupId: data.group_id === null ? groupId : data.group_id };
  } finally {
    await userLogout(cfg, token);
  }
}

async function updateApiKeyGroup(cfg, keyId, groupId) {
  return adminPut(cfg, `/api/v1/admin/api-keys/${keyId}`, { group_id: groupId });
}

async function listUserKeys(cfg, userId) {
  const data = await adminGet(cfg, `/api/v1/admin/users/${userId}/api-keys?page=1&page_size=100`);
  return listFrom(data);
}

function activeSubscriptionForGroup(subscriptions, groupId) {
  const now = Date.now();
  let best = null;
  let bestAt = 0;
  for (const item of subscriptions || []) {
    if (!item || item.status !== "active") continue;
    if (Number(item.group_id) !== Number(groupId)) continue;
    const expiresAt = item.expires_at || item.expiresAt;
    const parsed = Date.parse(String(expiresAt || ""));
    if (!Number.isFinite(parsed) || parsed <= now) continue;
    if (parsed > bestAt) {
      bestAt = parsed;
      best = { expiresAt, subscriptionId: item.id };
    }
  }
  return best;
}

async function fetchCatalogGroupIds(cfg) {
  const groups = new Set();
  try {
    const result = await httpJson(
      `${cfg.base}/api/v1/model-plaza/catalog`,
      { method: "GET", headers: { "User-Agent": "HyperCode-Cloud" } },
      10000,
    );
    const data = requireSuccess("Trust3 model catalog", result);
    const models = data && data.models;
    if (models && typeof models === "object" && !Array.isArray(models)) {
      for (const item of Object.values(models)) {
        const groupId = Number(item && item.group_id);
        if (Number.isInteger(groupId) && groupId > 0) groups.add(groupId);
      }
    }
  } catch {
    // Fallback below keeps provisioning working if the public catalog is temporarily unavailable.
  }
  if (!groups.size) {
    for (const raw of String(process.env.TRUST3_BALANCE_GROUP_IDS || "15,22,23").split(",")) {
      const groupId = Number(raw.trim());
      if (Number.isInteger(groupId) && groupId > 0) groups.add(groupId);
    }
  }
  return [...groups].sort((a, b) => a - b);
}

function normalizeUserKey(item, expiresAt = null) {
  if (!item || item.status !== "active" || typeof item.key !== "string" || !item.key) return null;
  const groupId = Number(item.group_id ?? (item.group && item.group.id));
  const platform = item.group && typeof item.group.platform === "string" ? item.group.platform : null;
  return {
    keyId: item.id,
    apiKey: item.key,
    groupId: Number.isInteger(groupId) && groupId > 0 ? groupId : null,
    platform,
    expiresAt: expiresAt || null,
  };
}

async function ensureAdminApiKey(cfg, userId, groupId, existingKeys) {
  const existing = (existingKeys || []).find(
    (item) => item && item.status === "active" && typeof item.key === "string" && Number(item.group_id) === Number(groupId),
  );
  if (existing) return normalizeUserKey(existing);
  const data = await adminPost(cfg, `/api/v1/admin/users/${encodeURIComponent(String(userId))}/api-keys`, {
    name: `${cfg.keyName} ${groupId}`,
    group_id: groupId,
  });
  if (!data || typeof data.key !== "string" || !data.key) {
    throw new Error("Trust3 admin API key creation returned no key");
  }
  return normalizeUserKey(data, null) || {
    keyId: data.id,
    apiKey: data.key,
    groupId,
    platform: (data.group && data.group.platform) || null,
    expiresAt: null,
  };
}

async function deleteManagedKey(cfg, email, password, keyId) {
  const token = await userLogin(cfg, email, password);
  try {
    let targetId = keyId;
    if (!targetId) {
      const result = await httpJson(`${cfg.base}/api/v1/keys?page=1&page_size=50`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = requireSuccess("Trust3 API key list", result);
      const managed = listFrom(data).find(
        (item) => item && item.name === cfg.keyName && item.status === "active",
      );
      targetId = managed && managed.id;
    }
    if (!targetId) return { deleted: false };
    const result = await httpJson(`${cfg.base}/api/v1/keys/${targetId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!result.response.ok) return { deleted: false };
    return { deleted: true, keyId: targetId };
  } finally {
    await userLogout(cfg, token);
  }
}

async function pickPaidSubscription(cfg, subscriptions) {
  const active = activeSubscriptions(subscriptions).filter((item) =>
    cfg.paidGroupIds.includes(Number(item.group_id)),
  );
  active.sort((a, b) => Date.parse(String(b.expires_at || "")) - Date.parse(String(a.expires_at || "")));
  return active[0];
}

function paidInfo(subscription) {
  if (!subscription) return null;
  return {
    id: subscription.id,
    groupId: Number(subscription.group_id),
    expiresAt: subscription.expires_at,
  };
}

function cleanRecord(record) {
  if (!record || typeof record !== "object") return {};
  const copy = { ...record };
  if (!copy.apiKey) delete copy.apiKey;
  if (!copy.keyId) delete copy.keyId;
  if (!copy.trialSubscriptionId) delete copy.trialSubscriptionId;
  if (!copy.paidSubscriptionId) delete copy.paidSubscriptionId;
  if (!copy.syncedSubscriptionId) delete copy.syncedSubscriptionId;
  return copy;
}

function mergeRecord(existing, update) {
  const merged = { ...cleanRecord(existing), ...cleanRecord(update) };
  // Explicit undefined in an update clears the field (for example syncedSubscriptionId
  // after a downgrade); cleanRecord strips it for storage, so apply clears here.
  for (const [key, value] of Object.entries(update || {})) {
    if (value === undefined) delete merged[key];
  }
  if (!merged.apiKey && existing && existing.apiKey) merged.apiKey = existing.apiKey;
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[key];
  }
  merged.syncedAt = new Date().toISOString();
  return merged;
}

async function syncOnSignup({ email, password }) {
  const cfg = config();
  if (!cfg.enabled) return { ok: false, disabled: true };
  const normalized = String(email || "").trim().toLowerCase();
  let user = await findUserByEmail(cfg, normalized);
  let created = false;
  if (user) {
    const synced = await syncOnLogin({
      email: normalized,
      password,
      existing: { userId: user.id, email: normalized, owned: false },
    });
    return {
      ok: true,
      created: false,
      record: synced.record,
      paidSubscription: synced.paidSubscription,
    };
  }
  user = await createUser(cfg, normalized, password);
  created = true;
  let subscription;
  let trialError;
  try {
    const trial = await ensureTrial(cfg, user.id);
    subscription = trial.subscription;
  } catch (error) {
    trialError = error.message;
  }
  let key;
  let keyError;
  try {
    key = await createApiKey(cfg, normalized, password, cfg.trialGroupId);
  } catch (error) {
    keyError = error.message;
  }
  const trialExpiresAt = subscription && (subscription.expires_at || subscription.expiresAt);
  const primary = key
    ? {
        keyId: key.keyId,
        apiKey: key.apiKey,
        groupId: key.groupId,
        platform: null,
        expiresAt: trialExpiresAt || null,
      }
    : null;
  return {
    ok: true,
    created,
    record: cleanRecord({
      userId: user.id,
      email: normalized,
      owned: true,
      keyId: key && key.keyId,
      apiKey: key && key.apiKey,
      groupId: key ? key.groupId : cfg.trialGroupId,
      keys: primary ? [primary] : [],
      groupExpiresAt: trialExpiresAt,
      trialSubscriptionId: subscription && subscription.id,
      trialUntil: trialExpiresAt,
    }),
    paidSubscription: null,
    trialError,
    keyError,
  };
}

async function syncOnLogin({ email, password, existing }) {
  const cfg = config();
  if (!cfg.enabled) return { ok: false, disabled: true };
  const normalized = String(email || "").trim().toLowerCase();
  const previous = cleanRecord(existing);
  let userId = previous.userId;
  let owned = previous.owned;
  let created = false;
  if (!userId) {
    const found = await findUserByEmail(cfg, normalized);
    if (found) {
      userId = found.id;
      if (owned === undefined) owned = false;
    } else {
      const user = await createUser(cfg, normalized, password);
      userId = user.id;
      owned = true;
      created = true;
      try {
        const trial = await ensureTrial(cfg, userId);
        previous.trialSubscriptionId = trial.subscription && trial.subscription.id;
        previous.trialUntil = trial.subscription && (trial.subscription.expires_at || trial.subscription.expiresAt);
      } catch {
        // Best-effort; an existing Trust3 backend issue must not block HyperCode login.
      }
    }
  }
  let subs = await listSubscriptions(cfg, userId);
  const paidSubscription = await pickPaidSubscription(cfg, subs);
  const active = activeSubscriptions(subs);
  const chosenSubscription =
    paidSubscription ||
    active.find((item) => Number(item.group_id) === cfg.trialGroupId) ||
    active[0];
  const chosenGroup = chosenSubscription ? Number(chosenSubscription.group_id) : null;
  const chosenExpiresAt = chosenSubscription
    ? chosenSubscription.expires_at || chosenSubscription.expiresAt || null
    : null;

  let detail = null;
  try {
    detail = await getUserDetail(cfg, userId);
  } catch {
    // Balance lookup is best-effort; existing subscription routing still works without it.
  }
  const balance = Number(detail && detail.balance) || 0;
  let rawKeys = [];
  try {
    rawKeys = await listUserKeys(cfg, userId);
  } catch {
    // The account may predate key listing; fall back to the legacy managed key below.
  }

  const selected = new Map();
  const putKey = (entry) => {
    if (!entry || !entry.apiKey || !entry.keyId) return;
    selected.set(`${entry.groupId ?? "none"}:${entry.keyId}:${entry.expiresAt ?? "none"}`, entry);
  };
  let keyError;
  let catalogGroups = [];
  if (balance > 0 || rawKeys.length) {
    try {
      catalogGroups = await fetchCatalogGroupIds(cfg);
    } catch (error) {
      keyError = error.message;
    }
  }

  // 1. Active subscription/trial key (existing behavior).
  if (chosenGroup !== null && chosenExpiresAt) {
    let subscriptionKey = null;
    try {
      subscriptionKey = await ensureAdminApiKey(cfg, userId, chosenGroup, rawKeys);
    } catch (error) {
      keyError = error.message;
    }
    if (!subscriptionKey && previous.keyId && previous.apiKey && Number(previous.groupId) === chosenGroup) {
      subscriptionKey = {
        keyId: previous.keyId,
        apiKey: previous.apiKey,
        groupId: chosenGroup,
        platform: previous.platform || null,
      };
    }
    if (!subscriptionKey && created && password) {
      try {
        const legacy = await createApiKey(cfg, normalized, password, chosenGroup);
        subscriptionKey = {
          keyId: legacy.keyId,
          apiKey: legacy.apiKey,
          groupId: legacy.groupId,
          platform: null,
        };
      } catch (error) {
        keyError = error.message;
      }
    }
    if (subscriptionKey) {
      putKey({ ...subscriptionKey, expiresAt: chosenExpiresAt });
    }
  }

  // 2. Balance-backed standard keys: all groups in the live Trust3 model catalog.
  if (balance > 0) {
    // Prefer keys the user already owns; create missing managed keys through the
    // trusted admin endpoint (works for externally linked accounts too).
    for (const groupId of catalogGroups) {
      try {
        const key = await ensureAdminApiKey(cfg, userId, groupId, rawKeys);
        if (key && key.apiKey) putKey(key);
      } catch (error) {
        keyError = error.message;
        try {
          if (password && (created || owned)) {
            const legacy = await createApiKey(cfg, normalized, password, groupId);
            putKey({
              keyId: legacy.keyId,
              apiKey: legacy.apiKey,
              groupId: legacy.groupId,
              platform: null,
              expiresAt: null,
            });
          }
        } catch (fallbackError) {
          keyError = fallbackError.message;
        }
      }
    }
  }

  // 3. Existing active keys for catalog groups stay routable even when the
  // balance is temporarily empty; Trust3 enforces balance at request time and
  // a later top-up must not require another HyperCode sign-in to restore Claude.
  if (rawKeys.length) {
    const knownGroups = new Set(catalogGroups);
    for (const raw of rawKeys) {
      const key = normalizeUserKey(raw);
      if (!key) continue;
      if (knownGroups.size && key.groupId !== null && !knownGroups.has(key.groupId)) continue;
      if ([...selected.values()].some((entry) => entry.keyId === key.keyId)) continue;
      putKey(key);
    }
  }

  const keys = [...selected.values()];
  const preferredSubscriptionKey =
    chosenGroup !== null && chosenExpiresAt
      ? keys.find(
          (key) => key.groupId === chosenGroup && key.expiresAt === chosenExpiresAt,
        )
      : null;
  const primary = preferredSubscriptionKey || keys[0] || null;
  const record = mergeRecord(previous, {
    userId,
    email: normalized,
    owned: Boolean(owned),
    keys,
    balance,
    ...(primary
      ? {
          keyId: primary.keyId,
          apiKey: primary.apiKey,
          groupId: primary.groupId,
          platform: primary.platform || null,
        }
      : {}),
    groupExpiresAt: chosenExpiresAt,
  });
  if (!primary) {
    // No active entitlement: keep metadata but stop advertising a stale key.
    record.apiKey = undefined;
    record.keyId = undefined;
    record.keys = [];
  }
  return {
    ok: true,
    created,
    record,
    paidSubscription: paidInfo(paidSubscription),
    activeSubscription: chosenSubscription
      ? {
          id: chosenSubscription.id,
          groupId: chosenGroup,
          expiresAt: chosenExpiresAt,
        }
      : null,
    keyError,
  };
}

async function syncPaidPlan({ email, months, existing }) {
  const cfg = config();
  if (!cfg.enabled) return { ok: false, disabled: true };
  const normalized = String(email || "").trim().toLowerCase();
  const previous = cleanRecord(existing);
  let userId = previous.userId;
  if (!userId) {
    const found = await findUserByEmail(cfg, normalized);
    if (!found) return { ok: false, reason: "trust3_user_missing" };
    userId = found.id;
  }
  const subs = await listSubscriptions(cfg, userId);
  const activePaid = await pickPaidSubscription(cfg, subs);
  const days = Math.max(30, Math.trunc(Number(months || 1) * 30));
  let subscription;
  if (activePaid && Number(activePaid.group_id) === cfg.paidGroupId) {
    subscription = await extendSubscription(cfg, activePaid.id, days);
  } else {
    subscription = await assignSubscription(cfg, userId, cfg.paidGroupId, days, "HyperCode paid plan sync");
  }
  const paidExpiresAt = subscription && (subscription.expires_at || subscription.expiresAt);
  let rawKeys = [];
  try {
    rawKeys = await listUserKeys(cfg, userId);
  } catch {
    // key discovery is optional
  }
  let keyError;
  let paidKey = null;
  try {
    paidKey = await ensureAdminApiKey(cfg, userId, cfg.paidGroupId, rawKeys);
  } catch (error) {
    keyError = error.message;
    const managed = rawKeys.find(
      (item) => item && item.status === "active" && Number(item.group_id) === Number(cfg.paidGroupId),
    );
    paidKey = normalizeUserKey(managed);
  }
  if (paidKey && paidExpiresAt) {
    paidKey = { ...paidKey, expiresAt: paidExpiresAt };
  }
  const mergedKeys = (Array.isArray(previous.keys) ? previous.keys : []).filter(
    (key) => key && Number(key.groupId) !== Number(cfg.paidGroupId),
  );
  if (paidKey && paidKey.apiKey) mergedKeys.push(paidKey);
  const record = mergeRecord(previous, {
    userId,
    email: normalized,
    owned: previous.owned === undefined ? false : previous.owned,
    paidSubscriptionId: subscription && subscription.id,
    paidUntil: paidExpiresAt,
    syncedSubscriptionId: subscription && subscription.id,
    syncedPaidUntil: paidExpiresAt,
    pendingPaidMonths: undefined,
    pendingPaidAt: undefined,
    ...(paidKey && paidKey.apiKey
      ? { keyId: paidKey.keyId, apiKey: paidKey.apiKey, groupId: cfg.paidGroupId }
      : {}),
    keys: mergedKeys,
    groupExpiresAt: paidExpiresAt,
  });
  return {
    ok: true,
    record,
    subscriptionId: subscription && subscription.id,
    expiresAt: paidExpiresAt,
    keyId: (paidKey && paidKey.keyId) || record.keyId || null,
    keyError,
  };
}

/**
 * All active paid subscriptions on Trust3, indexed by Trust3 user id. Uses the
 * admin subscription list filtered by paid group instead of one request per user.
 */
async function activePaidSubscriptions() {
  const cfg = config();
  if (!cfg.enabled) return new Map();
  const best = new Map();
  for (const groupId of cfg.paidGroupIds) {
    let page = 1;
    for (;;) {
      const data = await adminGet(
        cfg,
        `/api/v1/admin/subscriptions?status=active&group_id=${encodeURIComponent(String(groupId))}&page=${page}&page_size=100`,
      );
      const items = listFrom(data);
      for (const item of items) {
        if (!item || item.status !== "active") continue;
        const expires = Date.parse(String(item.expires_at || item.expiresAt || ""));
        if (!Number.isFinite(expires) || expires <= Date.now()) continue;
        const userId = Number(item.user_id ?? item.userId);
        if (!Number.isInteger(userId) || userId <= 0) continue;
        const current = best.get(userId);
        const currentExpires = current
          ? Date.parse(String(current.expires_at || current.expiresAt || ""))
          : 0;
        if (!current || expires > currentExpires) best.set(userId, item);
      }
      const pages = Number((data && data.pages) || 1);
      const total = Number((data && data.total) || 0);
      if (items.length < 100 || page >= pages || (total > 0 && page * 100 >= total) || page >= 50) {
        break;
      }
      page += 1;
    }
  }
  return best;
}

/**
 * Reflect a paid subscription bought directly on Trust3 onto the linked user
 * record (group + expiry + managed key binding). Shared-plan sync fields are
 * left to the caller so upgradeSharedFromTrust3 still performs the account upgrade.
 */
async function applyPaidSubscription({ email, existing, subscription }) {
  const cfg = config();
  if (!cfg.enabled) return { ok: false, disabled: true };
  const normalized = String(email || "").trim().toLowerCase();
  const previous = cleanRecord(existing);
  const userId = Number(subscription.user_id ?? subscription.userId ?? previous.userId);
  const groupId = Number(subscription.group_id);
  const expiresAt = subscription.expires_at || subscription.expiresAt;
  let keyId = previous.keyId;
  if (!keyId) {
    try {
      const keys = await listUserKeys(cfg, userId);
      const managed = keys.find(
        (item) => item && item.name === cfg.keyName && item.status === "active",
      );
      if (managed && managed.id) keyId = managed.id;
    } catch {
      // key discovery is optional
    }
  }
  let keyError;
  let groupReady = Boolean(keyId) && Number(previous.groupId) === groupId;
  if (keyId && !groupReady) {
    try {
      await updateApiKeyGroup(cfg, keyId, groupId);
      groupReady = true;
    } catch (error) {
      keyError = error.message;
    }
  }
  const record = mergeRecord(previous, {
    userId,
    email: normalized,
    ...(keyId ? { keyId } : {}),
    paidSubscriptionId: subscription.id,
    paidUntil: expiresAt,
    groupId: groupReady ? groupId : previous.groupId,
    groupExpiresAt: groupReady ? expiresAt : previous.groupExpiresAt,
    pendingPaidMonths: undefined,
    pendingPaidAt: undefined,
  });
  return { ok: true, record, keyId: keyId || null, keyError, groupId, expiresAt };
}

async function paidSubscriptionFor({ userId, email }) {
  const cfg = config();
  if (!cfg.enabled) return null;
  let id = userId;
  if (!id) {
    try {
      const found = await findUserByEmail(cfg, email);
      id = found && found.id;
    } catch {
      return null;
    }
  }
  if (!id) return null;
  try {
    const subs = await listSubscriptions(cfg, id);
    const paid = await pickPaidSubscription(cfg, subs);
    if (!paid) return null;
    return {
      ...paidInfo(paid),
      userId: id,
    };
  } catch {
    return null;
  }
}

async function syncPassword({ email, password, existing }) {
  const cfg = config();
  if (!cfg.enabled) return { ok: false, disabled: true };
  const record = cleanRecord(existing);
  if (!record.userId || !record.owned) return { ok: false, skipped: true };
  await adminPut(cfg, `/api/v1/admin/users/${record.userId}`, { password });
  return { ok: true };
}

async function removeUser({ email, password, existing }) {
  const cfg = config();
  if (!cfg.enabled) return { ok: false, disabled: true };
  const record = cleanRecord(existing);
  const normalized = String(email || "").trim().toLowerCase();
  let userId = record.userId;
  if (!userId) {
    try {
      const found = await findUserByEmail(cfg, normalized);
      userId = found && found.id;
    } catch {
      return { ok: false, skipped: true };
    }
  }
  if (!userId) return { ok: false, skipped: true };

  const detail = await getUserDetail(cfg, userId).catch(() => null);
  const balance =
    Math.max(0, Number(detail && detail.balance) || 0) +
    Math.max(0, Number(detail && detail.frozen_balance) || 0);
  const subs = await listSubscriptions(cfg, userId).catch(() => []);
  const hasPaid = Boolean(await pickPaidSubscription(cfg, subs));
  const keepUser = !record.owned || balance > 0.5 || hasPaid;

  if (!keepUser) {
    await adminDelete(cfg, `/api/v1/admin/users/${userId}`);
    return { ok: true, action: "deleted" };
  }

  // Deleting the HyperCode account must revoke the key HyperCode minted for
  // cloud use, while keeping any Trust3 balance/subscription the user paid for.
  let revoked = false;
  if (password) {
    try {
      revoked = (await deleteManagedKey(cfg, normalized, password, record.keyId)).deleted;
    } catch {
      // Linked accounts may use a different Trust3 password; fall back to admin unbind.
    }
  }
  if (!revoked) {
    let keyId = record.keyId;
    if (!keyId) {
      try {
        const keys = await listUserKeys(cfg, userId);
        const managed = keys.find((item) => item && item.name === cfg.keyName);
        if (managed && managed.id) keyId = managed.id;
      } catch {
        // best effort
      }
    }
    if (keyId) {
      try {
        await updateApiKeyGroup(cfg, keyId, 0);
      } catch {
        // best effort
      }
    }
  }
  return {
    ok: true,
    action: record.owned ? "kept_external_value" : "unlinked",
    keyRevoked: revoked,
  };
}

module.exports = {
  status,
  syncOnSignup,
  syncOnLogin,
  syncPaidPlan,
  activePaidSubscriptions,
  applyPaidSubscription,
  paidSubscriptionFor,
  syncPassword,
  removeUser,
  mergeRecord,
};
