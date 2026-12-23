// HyperCode account settings: license activation and trial status (same contract as the
// Electron 0.2.x app) plus one-click Trust3 compute-gateway pairing. The Trust3 key is stored
// through the local OpenCode server's credential store, never in this plugin's UI state.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const BILLING_BASE = "https://awareliquid.ai/billing";
const GATEWAY_API = "https://api.trust3.pro";
const GATEWAY_SITE = "https://www.trust3.pro";
const PURCHASE_URL = "https://www.trust3.pro/purchase";
const TRIAL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIGRATION_FILE = "electron-migration.json";

const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, color: "text-muted", wrap: true });
const ERROR_TEXT = Object.freeze({ ...MUTED, color: "status-danger", role: "alert" });

function asObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function padNumber(value, width) {
    let text = String(Math.max(0, Math.floor(value)));
    while (text.length < width) text = "0" + text;
    return text;
}

/** Parses an ISO-8601 UTC timestamp to epoch milliseconds without relying on the Date global. */
function parseIsoMs(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?Z?$/.exec(text);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4] || "0");
    const minute = Number(match[5] || "0");
    const second = Number(match[6] || "0");
    const fraction = (match[7] || "0") + "000";
    const ms = Number(fraction.slice(0, 3));
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    if (hour > 23 || minute > 59 || second > 60) return null;
    const y = month <= 2 ? year - 1 : year;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    const days = era * 146097 + doe - 719468;
    return days * 86400000 + hour * 3600000 + minute * 60000 + second * 1000 + ms;
}

/** Formats epoch milliseconds as an ISO-8601 UTC timestamp without relying on the Date global. */
function isoFromMs(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const millis = ((Math.floor(ms) % 1000) + 1000) % 1000;
    const days = Math.floor(totalSeconds / 86400);
    let seconds = totalSeconds - days * 86400;
    const hour = Math.floor(seconds / 3600);
    seconds -= hour * 3600;
    const minute = Math.floor(seconds / 60);
    const second = seconds - minute * 60;
    const shifted = days + 719468;
    const era = Math.floor(shifted / 146097);
    const doe = shifted - era * 146097;
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    const yearBase = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const month = mp + (mp < 10 ? 3 : -9);
    const year = yearBase + (month <= 2 ? 1 : 0);
    return (
        padNumber(year, 4) +
        "-" +
        padNumber(month, 2) +
        "-" +
        padNumber(day, 2) +
        "T" +
        padNumber(hour, 2) +
        ":" +
        padNumber(minute, 2) +
        ":" +
        padNumber(second, 2) +
        "." +
        padNumber(millis, 3) +
        "Z"
    );
}

function trialDaysLeft(nowMs, startMs) {
    if (typeof startMs !== "number") return TRIAL_DAYS;
    return Math.ceil(((nowMs - startMs) / DAY_MS) * -1 + TRIAL_DAYS);
}

function decideLicense(input) {
    const { nowMs, trialStartMs, hasKey, verify } = input;
    if (hasKey && verify.kind === "valid") {
        return { mode: "licensed", plan: verify.plan || "pro_monthly", expiresAt: verify.expiresAt ?? null };
    }
    const left = trialDaysLeft(nowMs, trialStartMs);
    if (hasKey && (verify.kind === "invalid" || verify.kind === "not-active")) {
        return left > 0 ? { mode: "trial", daysLeft: left } : { mode: "expired" };
    }
    if (left > 0) return { mode: "trial", daysLeft: left };
    if (verify.kind === "unconfigured" || verify.kind === "unreachable" || verify.kind === "not-tried") {
        return { mode: "trial", daysLeft: left };
    }
    return { mode: "expired" };
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Store = ctx.GetService("Store");
    const Http = ctx.GetService("Http");
    const Server = ctx.GetService("Server");
    const System = ctx.GetService("System");
    const Toast = ctx.GetService("Toast");
    const App = ctx.GetService("App");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();
    const keyEditor = ctx.CreateEditor("");
    const licenseStore = Store.Value("license", {});

    let status = null;
    let ready = false;
    let busy = false;
    let error = null;
    let keyDraft = "";
    let gatewayConnected = false;
    let gatewaySuffix = null;
    let gatewayBusy = false;
    let gatewayMessage = null;
    let gatewayModels = null;
    let gatewayCheckFailed = false;
    let disposed = false;

    function currentStore() {
        return asObject(licenseStore.Get());
    }

    function save(patch) {
        licenseStore.Set({ ...currentStore(), ...patch });
    }

    function machineId() {
        let id = currentStore().machineId;
        if (typeof id !== "string" || id.length === 0) {
            id = System.RandomId();
            save({ machineId: id });
        }
        return id;
    }

    function parseTrialStart(raw) {
        if (typeof raw !== "string" || raw.length === 0) return null;
        if (raw.trim().startsWith("{")) {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed.v === "string") {
                    const ms = parseIsoMs(parsed.v);
                    if (ms !== null) return ms;
                }
            } catch {}
            return 0;
        }
        const ms = parseIsoMs(raw);
        return ms === null ? 0 : ms;
    }

    function ensureTrialStart() {
        const existing = currentStore().trialStart;
        const parsed = parseTrialStart(existing);
        if (parsed !== null) {
            if (existing.trim().startsWith("{")) return parsed;
            // A plain ISO timestamp from an early build: keep it and wrap it.
            save({ trialStart: JSON.stringify({ v: isoFromMs(parsed), sig: "rune-v1" }) });
            return parsed;
        }
        const now = System.Now();
        save({ trialStart: JSON.stringify({ v: isoFromMs(now), sig: "rune-v1" }) });
        return now;
    }

    async function verifyLicenseKey(key, machine) {
        try {
            const res = await Http.FetchAsync({
                url: `${BILLING_BASE}/verify`,
                method: "POST",
                headers: { Accept: "application/json" },
                json: { license_key: key, machine_id: machine },
            });
            if (res.status === 200) {
                const body = asObject(res.json);
                if (body.valid) {
                    return {
                        kind: "valid",
                        plan: typeof body.plan === "string" && body.plan ? body.plan : "pro_monthly",
                        expiresAt: typeof body.expires_at === "string" ? body.expires_at : null,
                    };
                }
                return { kind: "invalid" };
            }
            if (res.status === 401) return { kind: "invalid" };
            if (res.status === 402) return { kind: "not-active" };
            if (res.status === 503) return { kind: "unconfigured" };
            return { kind: "unreachable" };
        } catch {
            return { kind: "unreachable" };
        }
    }

    async function refreshLicense() {
        const store = currentStore();
        const key = typeof store.key === "string" ? store.key.trim() : "";
        const hasKey = key.length > 0;
        const machine = machineId();
        const trialStartMs = ensureTrialStart();
        const nowMs = System.Now();
        const verify = hasKey ? await verifyLicenseKey(key, machine) : { kind: "not-tried" };
        const decision = decideLicense({ nowMs, trialStartMs, hasKey, verify });
        const left = trialDaysLeft(nowMs, trialStartMs);
        const needsAttention =
            decision.mode === "expired" || (decision.mode === "trial" && left <= 2 && verify.kind === "not-tried");
        save({
            hasKey,
            keySuffix: hasKey ? key.slice(-4) : null,
            plan: decision.mode === "licensed" ? decision.plan : null,
            expiresAt: decision.mode === "licensed" ? decision.expiresAt : null,
            verifiedAt: nowMs,
            verifyKind: verify.kind,
        });
        status = {
            decision,
            hasKey,
            keySuffix: hasKey ? key.slice(-4) : null,
            needsAttention,
            verifyKind: verify.kind,
        };
        ready = true;
    }

    async function readCredentialList() {
        const res = await Server.RequestAsync("GET", "local:/api/credential");
        if (!res || !res.ok) return null;
        const payload = res.json;
        if (Array.isArray(payload)) return payload;
        if (payload && Array.isArray(payload.data)) return payload.data;
        return null;
    }

    async function activeTrust3Credential() {
        const list = await readCredentialList();
        if (!list) return undefined;
        return list.find((item) => item && item.integrationID === "trust3" && item.active === true);
    }

    async function refreshGateway() {
        try {
            const active = await activeTrust3Credential();
            gatewayConnected = Boolean(active);
            const key = active && active.value && active.value.type === "key" && typeof active.value.key === "string"
                ? active.value.key
                : "";
            gatewaySuffix = key.length > 0 ? key.slice(-4) : null;
            gatewayCheckFailed = false;
            if (key.length > 0) {
                await loadGatewayModels(key);
            } else {
                gatewayModels = null;
            }
        } catch {
            gatewayConnected = false;
            gatewayCheckFailed = true;
            gatewayModels = null;
        }
        changed.Fire();
    }

    async function loadGatewayModels(key) {
        try {
            const res = await Http.FetchAsync({
                url: `${GATEWAY_API}/v1/models`,
                method: "GET",
                headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
            });
            if (res.ok && res.json && Array.isArray(res.json.data)) {
                gatewayModels = res.json.data.filter((item) => item && typeof item.id === "string" && item.id.length > 0).length;
            } else {
                gatewayModels = null;
            }
        } catch {
            gatewayModels = null;
        }
    }

    async function importMigratedTrust3Key(key) {
        if (typeof key !== "string" || key.trim().length === 0) return;
        try {
            const active = await activeTrust3Credential();
            if (active) return;
            await Server.RequestAsync("POST", "local:/api/credential", {
                integrationID: "trust3",
                label: "Trust3 account",
                value: { type: "key", key: key.trim() },
            });
        } catch (err) {
            console.warn("[hypercode] Trust3 credential migration failed", String(err));
        }
    }

    async function runMigration() {
        try {
            const raw = await App.ReadDataFileAsync(MIGRATION_FILE);
            if (!raw) return;
            const data = asObject(JSON.parse(raw));
            const store = currentStore();
            if (store.migrated !== true) {
                const patch = { migrated: true };
                const migratedMachine =
                    typeof data.licenseMachineId === "string" ? data.licenseMachineId : data.machineId;
                const migratedTrial = typeof data.licenseTrialStart === "string" ? data.licenseTrialStart : data.trialStart;
                if (!store.machineId && typeof migratedMachine === "string" && migratedMachine) {
                    patch.machineId = migratedMachine;
                }
                if (!store.trialStart && typeof migratedTrial === "string" && migratedTrial) {
                    patch.trialStart = migratedTrial;
                }
                if (!store.key && typeof data.licenseKey === "string" && data.licenseKey.trim()) {
                    patch.key = data.licenseKey.trim();
                    patch.hasKey = true;
                    patch.keySuffix = data.licenseKey.trim().slice(-4);
                }
                save(patch);
            }
            if (typeof data.trust3ApiKey === "string" && data.trust3ApiKey.trim()) {
                await importMigratedTrust3Key(data.trust3ApiKey.trim());
            }
            // The hand-off file may carry a license key or Trust3 API key. Once adopted into the
            // plugin store / credential store, remove the plaintext copy.
            await App.DeleteDataFileAsync(MIGRATION_FILE);
        } catch (err) {
            console.warn("[hypercode] legacy migration read failed", String(err));
        }
    }

    async function init() {
        await runMigration();
        await refreshLicense();
        await refreshGateway();
        changed.Fire();
    }

    keyEditor.Changed.Connect((value) => {
        keyDraft = value;
        changed.Fire();
    });

    async function activate() {
        if (busy) return;
        const key = keyEditor.Text().trim();
        if (!key) return;
        busy = true;
        error = null;
        changed.Fire();
        save({ key, hasKey: true, keySuffix: key.slice(-4) });
        try {
            await refreshLicense();
            if (status && status.decision.mode === "licensed") {
                keyEditor.SetText("");
                error = null;
                Toast.Success(I18n.T("toast.title"), I18n.T("license.proActive"));
            } else if (status && status.verifyKind === "unreachable") {
                error = I18n.T("license.verifyUnreachable");
            } else if (status && status.verifyKind === "unconfigured") {
                error = I18n.T("license.verifyNotConfigured");
            } else {
                error = I18n.T("license.invalid");
            }
        } catch {
            error = I18n.T("license.activateFailed");
        } finally {
            busy = false;
            changed.Fire();
        }
    }

    async function clearLicense() {
        if (busy) return;
        busy = true;
        error = null;
        changed.Fire();
        save({ key: null, hasKey: false, keySuffix: null, plan: null, expiresAt: null, verifyKind: "not-tried" });
        try {
            await refreshLicense();
        } finally {
            busy = false;
            changed.Fire();
        }
    }

    function parseEnvelope(payload) {
        return payload && typeof payload === "object" && payload.code === 0 ? asObject(payload.data) : null;
    }

    async function connectGateway() {
        if (gatewayBusy) return;
        gatewayBusy = true;
        gatewayMessage = null;
        gatewayCheckFailed = false;
        changed.Fire();
        try {
            const codeRes = await Http.FetchAsync({
                url: `${GATEWAY_API}/api/v1/hypercode/device/code`,
                method: "POST",
                headers: { Accept: "application/json" },
                json: {},
            });
            const codeData = parseEnvelope(codeRes.json);
            const deviceCode = codeData && typeof codeData.device_code === "string" ? codeData.device_code : "";
            if (!codeRes.ok || !deviceCode) throw new Error("pairing-unavailable");
            const userCode = codeData && typeof codeData.user_code === "string" ? codeData.user_code : "";
            const verificationUri = codeData && typeof codeData.verification_uri === "string" && codeData.verification_uri
                ? codeData.verification_uri
                : GATEWAY_SITE;
            gatewayMessage = I18n.T("gateway.waiting", { code: userCode || "…" });
            changed.Fire();
            System.OpenExternal(verificationUri);
            const intervalSeconds = Math.max(1, Math.min(Number(codeData && codeData.interval) || 5, 30));
            const expiresSeconds = Math.max(5, Math.min(Number(codeData && codeData.expires_in) || 600, 900));
            const deadline = System.Now() + expiresSeconds * 1000;
            let apiKey = null;
            while (System.Now() < deadline) {
                await task.wait(intervalSeconds);
                const tokenRes = await Http.FetchAsync({
                    url: `${GATEWAY_API}/api/v1/hypercode/device/token`,
                    method: "POST",
                    headers: { Accept: "application/json" },
                    json: { device_code: deviceCode },
                });
                const tokenData = parseEnvelope(tokenRes.json);
                if (!tokenData) continue;
                if (tokenData.status === "expired") {
                    gatewayMessage = I18n.T("gateway.expired");
                    return;
                }
                if (
                    tokenData.status === "approved" &&
                    typeof tokenData.api_key === "string" &&
                    tokenData.api_key.length > 0
                ) {
                    apiKey = tokenData.api_key;
                    break;
                }
            }
            if (!apiKey) {
                gatewayMessage = I18n.T("gateway.expired");
                return;
            }
            const saved = await Server.RequestAsync("POST", "local:/api/credential", {
                integrationID: "trust3",
                label: "HyperCode account",
                value: { type: "key", key: apiKey },
            });
            if (!saved || !saved.ok) throw new Error("credential-not-saved");
            let count = 0;
            try {
                const modelsRes = await Http.FetchAsync({
                    url: `${GATEWAY_API}/v1/models`,
                    method: "GET",
                    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
                });
                const items = modelsRes.json && Array.isArray(modelsRes.json.data) ? modelsRes.json.data : [];
                count = items.filter((item) => item && typeof item.id === "string" && item.id.length > 0).length;
            } catch {}
            gatewayConnected = true;
            gatewaySuffix = apiKey.slice(-4);
            gatewayModels = count > 0 ? count : null;
            gatewayMessage = count > 0
                ? I18n.T("gateway.connectedModels", { count })
                : I18n.T("gateway.connected");
            Toast.Success(I18n.T("toast.title"), gatewayMessage);
            await refreshLicense();
        } catch (err) {
            console.warn("[hypercode] gateway connect failed", String(err));
            gatewayMessage = I18n.T("gateway.failed");
        } finally {
            gatewayBusy = false;
            changed.Fire();
        }
    }

    function statusTitle() {
        if (!status) return I18n.T("license.notActivated");
        if (status.decision.mode === "licensed") return I18n.T("license.proActive");
        if (status.decision.mode === "trial") {
            return status.decision.daysLeft > 0
                ? I18n.T("license.trialLeft", { days: Math.max(0, status.decision.daysLeft) })
                : I18n.T("license.trialEnded");
        }
        return I18n.T("license.expired");
    }

    function statusDetail() {
        if (error) return error;
        if (!status) return "";
        if (status.decision.mode === "licensed") {
            const suffix = status.keySuffix ? ` · ••••${status.keySuffix}` : "";
            return status.decision.expiresAt
                ? `${status.decision.plan} · ${String(status.decision.expiresAt).slice(0, 10)}${suffix}`
                : `${status.decision.plan}${suffix}`;
        }
        if (status.hasKey && status.keySuffix) return `•••• ${status.keySuffix}`;
        return "";
    }

    function gatewayDetail() {
        if (gatewayMessage) return gatewayMessage;
        if (gatewayCheckFailed) return I18n.T("gateway.checkFailed");
        if (gatewayConnected) {
            return gatewaySuffix ? `${I18n.T("gateway.connected")} ••••${gatewaySuffix}` : I18n.T("gateway.connected");
        }
        return I18n.T("gateway.description");
    }

    function modelsDetail() {
        if (!gatewayConnected) return I18n.T("models.descriptionUnknown");
        if (gatewayModels != null) return I18n.T("models.description", { count: gatewayModels });
        return I18n.T("models.checking");
    }

    function renderPage() {
        const licensed = status && status.decision.mode === "licensed";
        const rows = [
            ui.settingsRow(
                {
                    id: "settings-hypercode-license",
                    title: statusTitle(),
                    description: statusDetail(),
                },
                ui.row({ key: "hypercode-license-actions", gap: 8, align: "center", wrap: true }, [
                    ui.button({
                        key: "hypercode-get-pro",
                        text: I18n.T("license.getPro"),
                        size: "small",
                        variant: "neutral",
                        onPress: () => System.OpenExternal(PURCHASE_URL),
                    }),
                    ...(status && status.hasKey
                        ? [
                              ui.button({
                                  key: "hypercode-clear-license",
                                  text: I18n.T("license.remove"),
                                  size: "small",
                                  variant: "ghost-muted",
                                  loading: busy,
                                  onPress: () => {
                                      task.spawn(clearLicense);
                                  },
                              }),
                          ]
                        : []),
                ])
            ),
        ];
        if (!licensed) {
            rows.push(
                ui.settingsRow(
                    {
                        id: "settings-hypercode-license-key",
                        title: I18n.T("license.keyTitle"),
                        description: I18n.T("license.keyDescription"),
                    },
                    ui.row({ key: "hypercode-license-key-row", gap: 8, align: "center" }, [
                        ui.field({
                            key: "hypercode-license-key-input",
                            editor: keyEditor,
                            placeholder: I18n.T("license.keyPlaceholder"),
                            w: 250,
                            disabled: busy,
                            clearable: keyDraft.length > 0 && !busy,
                            onSubmit: () => {
                                task.spawn(activate);
                            },
                        }),
                        ui.button({
                            key: "hypercode-license-activate",
                            text: I18n.T("license.activate"),
                            variant: "contrast",
                            size: "small",
                            disabled: keyDraft.trim().length === 0 || busy,
                            loading: busy,
                            onPress: () => {
                                task.spawn(activate);
                            },
                        }),
                    ])
                )
            );
        }
        if (error && error !== statusDetail()) {
            // Kept out of the license card's detail when the status row already shows it.
        }

        const licenseCard = ui.settingsList({ key: "hypercode-license-list", title: I18n.T("section.license") }, rows);
        const gatewayRows = [
            ui.settingsRow(
                {
                    id: "settings-hypercode-gateway",
                    title: I18n.T("gateway.title"),
                    description: gatewayDetail(),
                },
                ui.row({ key: "hypercode-gateway-actions", gap: 8, align: "center", wrap: true }, [
                    ui.button({
                        key: "hypercode-gateway-connect",
                        text: gatewayBusy ? I18n.T("gateway.waitingButton") : I18n.T("gateway.connect"),
                        variant: "contrast",
                        size: "small",
                        loading: gatewayBusy,
                        onPress: () => {
                            task.spawn(connectGateway);
                        },
                    }),
                    ui.button({
                        key: "hypercode-gateway-topup",
                        text: I18n.T("gateway.topUp"),
                        variant: "neutral",
                        size: "small",
                        onPress: () => System.OpenExternal(PURCHASE_URL),
                    }),
                ])
            ),
            ui.settingsRow(
                {
                    id: "settings-hypercode-models",
                    title: I18n.T("models.title"),
                    description: modelsDetail(),
                },
                ui.badge({
                    key: "hypercode-gateway-badge",
                    text: gatewayConnected ? I18n.T("gateway.connectedBadge") : I18n.T("gateway.notConnectedBadge"),
                    variant: gatewayConnected ? "success" : "neutral",
                })
            ),
        ];
        const gatewayCard = ui.settingsList({ key: "hypercode-gateway-list", title: I18n.T("section.gateway") }, gatewayRows);
        return ui.col({ key: "hypercode-settings-page", w: "full", gap: 16 }, [licenseCard, gatewayCard]);
    }

    ctx.AddSettingsPage({
        id: "hypercode",
        icon: "shield",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "settings-hypercode-license",
                title: I18n.T("license.statusTitle"),
                description: I18n.T("license.statusDescription"),
                keywords: "license pro trial activation subscription 许可证 试用 激活",
            },
            {
                id: "settings-hypercode-license-key",
                title: I18n.T("license.keyTitle"),
                description: I18n.T("license.keyDescription"),
                keywords: "license key activate 许可证 密钥",
            },
            {
                id: "settings-hypercode-gateway",
                title: I18n.T("gateway.title"),
                description: I18n.T("gateway.description"),
                keywords: "trust3 gateway connect account balance 算力 通道 连接",
            },
            {
                id: "settings-hypercode-models",
                title: I18n.T("models.title"),
                description: I18n.T("models.descriptionUnknown"),
                keywords: "trust3 models 模型",
            },
        ],
        render: (view) =>
            view.Memo(
                "hypercode-page",
                `${changed.Version()}|${licenseStore.Version()}|${keyEditor.Version()}|${I18n.Locale().id}`,
                () => renderPage()
            ),
    });

    ctx.AddCommand({
        id: "license",
        title: I18n.T("command.open"),
        run: () => Layout.OpenSettings("hypercode"),
    });

    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    task.spawn(async () => {
        if (disposed) return;
        try {
            await init();
        } catch (err) {
            console.warn("[hypercode] initialization failed", String(err));
            ready = true;
            changed.Fire();
        }
    });
});
