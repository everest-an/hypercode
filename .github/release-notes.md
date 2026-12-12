## What's new in 0.1.32

- **Agent orchestration plugin updated to oh-my-openagent 5.1.107.** Browser, coding, and research agents get the latest fixes without waiting for a full app release.
- **Independent plugin updates.** The orchestration plugin now updates from a published manifest, verifies its SHA-256, swaps atomically, and can restore the bundled version from Settings.
- **Clearer work modes.** The composer's agent picker now labels the two supported modes: **OpenCode Build** for direct work and **Sisyphus Ultraworker** for plan-and-delegate work. Other native agents remain available.
- Includes the 0.1.31 reliability work: sidecar watchdog, database maintenance, and faster startup.

## Install

**Windows** — download `hypercode-desktop-win-x64.exe` and double-click. The installer is signed with a Certum code-signing certificate. Windows SmartScreen can still show a reputation warning for a new release; choose **More info → Run anyway** only if you trust the download.

**macOS** — download the `.dmg` for your chip (`mac-arm64` for Apple Silicon, `mac-x64` for Intel) and drag HyperCode to Applications. The app is Developer ID-signed and notarized; no quarantine override is needed.

## Updating

Windows and macOS update from the latest published release. The orchestration plugin can also update on its own from **Settings → General → Updates**.