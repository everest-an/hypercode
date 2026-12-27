# System Prompts

Most prompts in this directory override the baseline prompt at `packages/core/src/session/runner/prompt/system.txt` (see `packages/core/src/plugin/optimize.ts`; `anthropic.txt`, `meta.txt` and `kimi.txt` append to it, and `meta-ember.txt` inserts after its opening line).

All baseline and override prompts must keep the HyperCode assistant identity (`You are HyperCode, an AI agent running in HyperCode...`). This fork intentionally differs from upstream OpenCode here; preserve it on every sync. When updating high-level harness instructions in `system.txt` or any override prompt here — such as `# Harness` rules, `<system-update>`, `<background-result>`, `${OPENCODE_TOOL_GUIDANCE}`, or `# Working in codebases` — update the other override prompts in this directory too so they stay consistent.
