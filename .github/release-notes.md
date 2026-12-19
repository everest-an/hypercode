## What's new in 0.1.35

- **No more failed plugin dependency installs on every launch.** Packaged builds stamped a private engine version (`0.0.0-prod-…`) that does not exist on npm, so the engine tried to install `@opencode-ai/plugin` from the public registry on every startup and logged warnings each time. Official builds now skip that install, keeping `~/.config/hypercode` clean and startup logs quiet.
- Keeps the 0.1.34 vault work: save task answers as notes, ingest links/files into `melting-asphalt/sources/`, and vault-aware `AGENTS.md`.
- Keeps the 0.1.33 fixes: **Build** is the default work mode, all primary modes are listed (Build, Plan, Sisyphus Ultraworker, Prometheus, Atlas, office), labels no longer carry the OpenCode prefix, and the vault Graph view renders with clear empty/error states.

## Install

**Windows** — download `hypercode-desktop-win-x64.exe` and double-click. The installer is signed with a Certum code-signing certificate. Windows SmartScreen can still show a reputation warning for a new release; choose **More info → Run anyway** only if you trust the download.

**macOS** — download the `.dmg` for your chip (`mac-arm64` for Apple Silicon, `mac-x64` for Intel) and drag HyperCode to Applications. The app is Developer ID-signed and notarized; no quarantine override is needed.

## Updating

Windows and macOS update from the latest published release. The orchestration plugin can also update on its own from **Settings → General → Updates**.
