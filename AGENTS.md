# AGENTS.md — Maintainer Guide for `codex-plugin-agy`

This repository implements **`codex-plugin-agy`**, a native Google Antigravity plugin (for both Antigravity Desktop App / IDE and `agy` CLI) that wraps the local OpenAI Codex CLI (`codex app-server`).

This file guides AI coding agents maintaining or extending `codex-plugin-agy` itself.

---

## Repository Architecture

```text
codex-plugin-agy/
├── plugin.json                     # Antigravity plugin manifest (strictly whitelisted keys)
├── hooks.json                      # Root lifecycle hooks (Stop review gate)
├── AGENTS.md                       # Maintainer instructions (this file)
├── README.md                       # User documentation (Antigravity Desktop + agy CLI)
├── package.json / package-lock.json
├── tsconfig.app-server.json        # JSDoc TypeScript check against Codex app-server schema
├── assets/logo.svg                 # Square 128x128 SVG icon with ~10% transparent margin
├── agents/codex-rescue.md          # Native Antigravity subagent for task delegation
├── skills/                         # On-demand progressive skills (NO rules/ directory)
│   ├── codex-review/SKILL.md
│   ├── codex-adversarial-review/SKILL.md
│   ├── codex-rescue/SKILL.md
│   ├── codex-setup/SKILL.md
│   ├── codex-status/SKILL.md
│   ├── codex-result/SKILL.md
│   ├── codex-cancel/SKILL.md
│   └── gpt-5-4-prompting/          # Prompt composition skill + references/
├── prompts/                        # Shared prompt templates (adversarial review, stop gate)
├── schemas/                        # JSON schema for structured adversarial review output
├── scripts/
│   ├── codex-companion.mjs         # Main CLI runtime (setup, review, task, status, result, cancel)
│   ├── app-server-broker.mjs       # Shared JSON-RPC broker with idle auto-shutdown
│   ├── stop-review-gate-hook.mjs   # Antigravity Stop hook JSON entrypoint
│   ├── bump-version.mjs            # Version sync across package.json, package-lock.json, plugin.json
│   └── lib/*.mjs                   # App-server client, git helpers, state, rendering, job control
└── tests/*.test.mjs                # Node test runner suite (with fake Codex CLI fixture)
```

---

## Antigravity Plugin Schema & Design Constraints

1. **`plugin.json` Top-Level Key Whitelist**:
   - Only use supported Antigravity keys: `name`, `displayName`, `version`, `description`, `logo`, `suggestedPrompts`, `author`, `homepage`, `repository`, `disabled`.
   - Never add unknown keys such as `keywords` or `license`; the loader silently discards them.
2. **Zero Idle Context Overhead**:
   - Do **not** create a `rules/` directory. Embed review-only `STOP` guardrails and result-handling rules directly inside the relevant `skills/codex-*/SKILL.md` files so they load progressively on demand.
3. **`hooks.json` & `Stop` Hook Contract**:
   - Antigravity loads `hooks.json` strictly from the plugin root and passes camelCase JSON on `stdin`.
   - `Stop` handlers use a flat array (no `matcher`/`hooks` wrapper).
   - `scripts/stop-review-gate-hook.mjs` must always emit valid JSON on `stdout`:
     - `{"decision": "allow"}` to permit stopping;
     - `{"decision": "continue", "reason": "..."}` to block stopping and continue the turn.
   - Always fail open (`{"decision": "allow"}`) when `!stopReviewGate`, `terminationReason !== "NO_TOOL_CALL"`, `fullyIdle === false`, `executionNum >= 3`, or Codex CLI is unavailable.
4. **Skills (`skills/*/SKILL.md`)**:
   - Frontmatter `name` must match the folder name and include a clear third-person `description`. Do not add Claude-specific keys such as `user-invocable`.
   - Locate `<plugin_root>` two directories above the `SKILL.md` path shown in `<skills>`.
   - **No shell expansion or chaining**: invoke literal `node "<plugin_root>/scripts/codex-companion.mjs" ...` without `$VAR`, `${VAR}`, `$(...)`, `&&`, or `;` so Antigravity's "Always Allow" prefix matching works cleanly.
   - **Sandbox split**: run read-only git sizing commands with `BypassSandbox: false`, and run `codex-companion.mjs` with `BypassSandbox: true` (required for `~/.codex` auth and network calls).
   - **Dual-surface support**: support both interactive Antigravity Desktop / `agy` TUI (`ask_question` + `WaitMsBeforeAsync: 500` native background wakeup without passing `--background` to `codex-companion.mjs`) and headless single-shot `agy -p` (no `ask_question`, synchronous completion in the same turn).
5. **Broker Idle Auto-Shutdown**:
   - Antigravity has no `SessionEnd` hook. `scripts/app-server-broker.mjs` implements an idle auto-shutdown timer (`DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000`, overridable via `CODEX_COMPANION_BROKER_IDLE_MS`) so detached brokers exit cleanly and clean up sockets/pipes and PID files when idle.
6. **Windows PowerShell & Discovery Safety**:
   - Pass complex or multi-line task prompts via `--prompt-file "<path>"` rather than inline shell arguments.
   - Keep `shell: false` for all git invocations in `scripts/lib/git.mjs`.
   - When installing locally into `~/.gemini/config/plugins/codex-plugin-agy` on Windows, use a real directory (`git clone`) rather than an NTFS Junction (`mklink /J`), as Antigravity's `os.ReadDir` scanner skips reparse points.

---

## Verification Commands

Always run these checks after making changes:

```bash
npm run check-version
npm test
npm run build
```

To update the release version across `package.json`, `package-lock.json`, and `plugin.json`:

```bash
node scripts/bump-version.mjs <x.y.z>
```
