## What's new in 0.1.34

- **Save answers back to the vault.** When a vault task finishes, **Save answer as note** writes the answer into `melting-asphalt/` with a date and `source: vault-task` frontmatter, so the next session starts from it instead of from zero.
- **Ingest links and files.** Paste a URL or local file path in the vault task bar and press **Ingest**: the agent turns it into a source note under `melting-asphalt/sources/`, with the origin and date recorded and `[[wiki links]]` to related notes.
- **Vault-aware agents.** New vaults ship an `AGENTS.md` guide telling agents to read `TODO-Colonization.md` and search existing notes before answering, and the `obsidian_write_note` tool now records `source`, `date` and `tags` in YAML frontmatter.
- Includes the 0.1.33 fixes: **Build** is the default mode, all primary modes are listed (Build, Plan, Sisyphus Ultraworker, Prometheus, Atlas, office), labels no longer carry the OpenCode prefix, and the vault Graph view renders correctly with clear empty/error states.

## Install

**Windows** — download `hypercode-desktop-win-x64.exe` and double-click. The installer is signed with a Certum code-signing certificate. Windows SmartScreen can still show a reputation warning for a new release; choose **More info → Run anyway** only if you trust the download.

**macOS** — download the `.dmg` for your chip (`mac-arm64` for Apple Silicon, `mac-x64` for Intel) and drag HyperCode to Applications. The app is Developer ID-signed and notarized; no quarantine override is needed.

## Updating

Windows and macOS update from the latest published release. The orchestration plugin can also update on its own from **Settings → General → Updates**.
