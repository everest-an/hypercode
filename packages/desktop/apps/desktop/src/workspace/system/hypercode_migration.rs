//! One-time hand-off of HyperCode Desktop (Electron 0.2.x) account state to the Rune app.
//!
//! The desktop plugin `hypercode` owns the license/trial UI and persists its state in this
//! app's SQLite store. Electron kept its state in `opencode.settings` under the app's
//! `userData` folder. This module reads the legacy values and writes a small JSON hand-off
//! file into the plugin's data directory; the plugin applies it on first launch and marks the
//! migration complete. Nothing here deletes or modifies the old app's data.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Write the legacy account hand-off for the `hypercode` plugin, if any legacy state exists.
pub fn migrate() {
    let Some(target) = plugin_data_dir() else { return };
    let payload = collect_legacy();
    let Some(payload) = payload else { return };
    let file = target.join("electron-migration.json");
    if file.exists() {
        return;
    }
    if std::fs::create_dir_all(&target).is_err() {
        return;
    }
    if let Ok(text) = serde_json::to_string_pretty(&payload) {
        if std::fs::write(&file, format!("{text}\n")).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
}

fn plugin_data_dir() -> Option<PathBuf> {
    Some(crate::dirs::data()?.join("plugin-data").join("hypercode"))
}

fn collect_legacy() -> Option<Value> {
    let mut license_key: Option<String> = None;
    let mut machine_id: Option<String> = None;
    let mut trial_start: Option<String> = None;
    let mut source: Option<String> = None;

    for dir in legacy_electron_dirs() {
        let file = dir.join("opencode.settings");
        let Ok(raw) = std::fs::read_to_string(&file) else { continue };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else { continue };
        let Some(obj) = value.as_object() else { continue };
        if license_key.is_none() {
            license_key = string_field(obj, "licenseKey");
        }
        if machine_id.is_none() {
            machine_id = string_field(obj, "licenseMachineId");
        }
        if trial_start.is_none() {
            trial_start = string_field(obj, "licenseTrialStart");
        }
        if license_key.is_some() || machine_id.is_some() || trial_start.is_some() {
            source = Some(file.display().to_string());
            break;
        }
    }

    let trust3_key = legacy_trust3_key();

    if license_key.is_none() && machine_id.is_none() && trial_start.is_none() && trust3_key.is_none() {
        return None;
    }
    Some(json!({
        "source": source,
        "licenseKey": license_key,
        "licenseMachineId": machine_id,
        "licenseTrialStart": trial_start,
        "trust3ApiKey": trust3_key,
    }))
}

fn string_field(obj: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Electron userData directories in channel priority order (same layout as `identity.ts`).
fn legacy_electron_dirs() -> Vec<PathBuf> {
    let names: &[&str] = match option_env!("OPENCODE_RUNE_BUILD_CHANNEL") {
        Some("stable") => &["ai.awareliquid.hypercode"],
        Some("beta") => &["ai.awareliquid.hypercode.beta"],
        _ => &["ai.awareliquid.hypercode.dev", "ai.awareliquid.hypercode"],
    };
    let mut out = Vec::new();
    for name in names {
        let Some(app) = rune::dirs::AppDirs::new(name) else { continue };
        for path in [app.config().to_path_buf(), app.data().to_path_buf()] {
            if !out.contains(&path) {
                out.push(path);
            }
        }
    }
    out
}

/// Trust3 gateway key left in the shared engine data/config by Electron 0.2.x (`auth.json` or
/// the `trust3` provider block in `opencode.jsonc`/`hypercode.json`). Rune reads the config's
/// provider block on its own, but importing the key into the credential store keeps it working
/// after the old `apiKey` field is cleaned out of a user's config.
fn legacy_trust3_key() -> Option<String> {
    let home = crate::dirs::home();
    if home.is_empty() {
        return None;
    }
    let home = PathBuf::from(home);
    let data_base = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"));
    let config_base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));

    if let Some(key) = auth_json_trust3_key(&data_base.join("opencode").join("auth.json")) {
        return Some(key);
    }

    let config_dir = config_base.join("opencode");
    for name in ["hypercode.jsonc", "hypercode.json", "opencode.jsonc", "opencode.json"] {
        if let Some(key) = config_trust3_key(&config_dir.join(name)) {
            return Some(key);
        }
    }
    None
}

fn auth_json_trust3_key(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let entry = value.get("trust3")?;
    match entry {
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str);
            if kind == Some("api") || kind == Some("key") {
                map.get("key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn config_trust3_key(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let start = raw.find("\"trust3\"")?;
    let tail = &raw[start..];
    let mut search = 0usize;
    while let Some(rel) = tail[search..].find("\"apiKey\"") {
        let idx = search + rel;
        let after = &tail[idx + "\"apiKey\"".len()..];
        let Some(colon) = after.find(':') else { break };
        let mut rest = after[colon + 1..].trim_start();
        if let Some(stripped) = rest.strip_prefix('"') {
            rest = stripped;
            let end = rest.find('"')?;
            let value = rest[..end].trim();
            if !value.is_empty() {
                return Some(value.to_owned());
            }
        }
        search = idx + "\"apiKey\"".len();
    }
    None
}
