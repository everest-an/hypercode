## What's new in 0.1.33

- **Regular tasks start fast again.** New sessions default to **OpenCode Build**, the direct executor. **Sisyphus Ultraworker** stays available for long plan-and-delegate work, but it is no longer the default.
- **The native work modes are back in the picker.** OpenCode Build and OpenCode Plan are selectable again even when the orchestration plugin hides or replaces them, and the picker only lists agents that can actually own a session.
- **The vault Graph view works.** It now sizes its canvas correctly, and shows an explicit loading, error, or empty-vault state instead of a blank page.
- Keeps the 0.1.32 foundation: validated oh-my-openagent 5.1.34, independent plugin updates, sidecar watchdog, and database maintenance.

## Install

**Windows** — download `hypercode-desktop-win-x64.exe` and double-click. The installer is signed with a Certum code-signing certificate. Windows SmartScreen can still show a reputation warning for a new release; choose **More info → Run anyway** only if you trust the download.

**macOS** — download the `.dmg` for your chip (`mac-arm64` for Apple Silicon, `mac-x64` for Intel) and drag HyperCode to Applications. The app is Developer ID-signed and notarized; no quarantine override is needed.

## Updating

Windows and macOS update from the latest published release. The orchestration plugin can also update on its own from **Settings → General → Updates**.
