# Codex for Antigravity (`codex-plugin-agy`)

Use OpenAI Codex natively inside **Antigravity Desktop App (Antigravity 2.0 / IDE)** and **Antigravity CLI (`agy` interactive TUI & `agy -p` headless mode)** for code reviews, adversarial challenge reviews, stop-time review gates, and rescue task delegation.

---

## Features

- **`/codex-review`**: Read-only Codex code review using Codex's built-in reviewer (uncommitted changes or branch diff against `--base <ref>`).
- **`/codex-adversarial-review`**: Steerable challenge review that questions architecture, assumptions, tradeoffs, and failure modes.
- **`/codex-rescue`** + **`codex-rescue` subagent**: Delegate root-cause diagnosis, investigation, or targeted implementation fixes to Codex (supporting `--resume`, `--fresh`, `--model`, `--effort`).
- **`/codex-status`**, **`/codex-result`**, **`/codex-cancel`**: Inspect active or past jobs, retrieve complete outputs (`codex resume <threadId>`), and interrupt running jobs.
- **`/codex-setup`**: Check local Codex CLI & authentication readiness, install `@openai/codex`, and toggle the optional `Stop` review gate (`--enable-review-gate` / `--disable-review-gate`).
- **Zero idle context overhead**: Built strictly with progressive Skills, a dedicated Subagent, and a root `Stop` Hook — no always-on `rules/` files inflating unrelated conversations.
- **Automatic broker cleanup**: Shared `app-server-broker.mjs` automatically shuts down after 15 minutes of inactivity so no background Codex process leaks across Desktop or CLI sessions.

---

## Requirements

- **ChatGPT subscription (including Free) or OpenAI API key** configured in your local Codex CLI ([Codex pricing](https://developers.openai.com/codex/pricing))
- **Node.js 18.18 or later**
- **OpenAI Codex CLI** (`npm install -g @openai/codex`)

---

## Installation

### Option 1: Install via `agy` CLI

```bash
agy plugin install https://github.com/helebest/codex-plugin-agy
```

### Option 2: Clone Directly into Global Plugins Directory (Recommended)

Clone this repository directly into `~/.gemini/config/plugins/codex-plugin-agy` (update anytime with `git pull`):

**Windows (PowerShell):**

```powershell
git clone https://github.com/helebest/codex-plugin-agy.git "$env:USERPROFILE\.gemini\config\plugins\codex-plugin-agy"
```

**macOS / Linux:**

```bash
git clone https://github.com/helebest/codex-plugin-agy.git ~/.gemini/config/plugins/codex-plugin-agy
```

> [!TIP]
> On Windows, clone or copy a real directory into `~/.gemini/config/plugins/` rather than creating an NTFS Junction (`mklink /J`), because Antigravity's directory scanner skips reparse points during one-level plugin discovery. If developing from a separate folder, register its parent directory via `~/.gemini/config/plugins.json`.

Then verify setup inside Antigravity Desktop or `agy`:

```text
/codex-setup
```

If Codex is not authenticated yet, run in your terminal:

```bash
codex login
```

*(If browser OAuth is unavailable, use `codex login --device-auth` or `codex login --with-api-key`.)*

---

## Usage Guide

### `/codex-review`

Runs Codex's built-in read-only review on uncommitted working-tree changes or against a base branch.

```text
/codex-review
/codex-review --base main
/codex-review --scope working-tree --wait
/codex-review --background
```

> [!NOTE]
> In interactive Antigravity Desktop and `agy` TUI sessions, choosing background execution runs Codex in Antigravity's native Background Tasks and automatically wakes up your conversation with the final report when finished. Review skills always stop after presenting findings and never modify files unless you explicitly ask which items to fix.

### `/codex-adversarial-review`

Runs a skeptical challenge review focused on design flaws, concurrency hazards, data-loss risks, and edge cases.

```text
/codex-adversarial-review
/codex-adversarial-review --base main challenge the retry idempotency and cache invalidation design
/codex-adversarial-review --background focus on auth boundaries and error recovery
```

### `/codex-rescue`

Delegates debugging, research, or explicit code fixes to the `codex-rescue` subagent.

```text
/codex-rescue investigate why the integration test fails on Windows
/codex-rescue fix the race condition with the smallest safe patch
/codex-rescue --resume apply the top fix from the previous thread
/codex-rescue --model spark --effort medium diagnose the slow query
```

### `/codex-status`, `/codex-result`, and `/codex-cancel`

```text
/codex-status
/codex-status review-abc123
/codex-result
/codex-cancel task-xyz789
```

Finished job reports include the Codex session ID, and persistent rescue task reports also include the `codex resume <threadId>` command so you can continue directly in the Codex CLI or app.

### `/codex-setup` & Stop-Time Review Gate

```text
/codex-setup
/codex-setup --enable-review-gate
/codex-setup --disable-review-gate
```

When the review gate is enabled, `hooks.json` registers a `Stop` hook (`scripts/stop-review-gate-hook.mjs`) that evaluates the latest Antigravity response and repository state before stopping:

- Automatically allows stopping (fails open) when the review gate is disabled, `terminationReason !== "NO_TOOL_CALL"`, background tasks are still active (`fullyIdle === false`), `executionNum >= 3` (hard anti-loop cap), Codex CLI is unavailable, or the stop-gate review errors or times out.
- Emits `{"decision": "continue", "reason": "..."}` only when Codex finds unresolved issues (`BLOCK:`) from the previous turn's code edits.

### Headless Single-Shot Mode (`agy -p`)

In non-interactive scripts or CI automation (`agy -p "..."`), all Codex skills skip interactive confirmation prompts and complete synchronously in the same turn:

```bash
agy -p "/codex-review --base main"
agy -p "/codex-adversarial-review check error handling in scripts/codex-companion.mjs"
agy -p "/codex-setup"
```

### Tip: One-Click "Always Allow" Approval

All skills invoke `node "<plugin_root>/scripts/codex-companion.mjs" ...` using literal paths without shell variable expansion (`$VAR`) or command chaining (`&&`). Approving **Always Allow** once on `node "<plugin_root>/scripts/codex-companion.mjs"` lets subsequent Codex plugin commands run smoothly without repeated prompts.

---

## Codex Configuration

The plugin delegates directly to your machine-local `codex` CLI and respects both:

- User config: `~/.codex/config.toml`
- Trusted project config: `.codex/config.toml`

Example `.codex/config.toml`:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

---

## Development & Testing

```bash
npm ci
npm run check-version
npm test
npm run build
```

See [AGENTS.md](./AGENTS.md) for maintainer guidelines.

---

## License & Attribution

Licensed under the [Apache License 2.0](./LICENSE).

Based on OpenAI's [`codex-plugin-cc`](https://github.com/openai/codex-plugin-cc), refactored natively for Google Antigravity by [`helebest`](https://github.com/helebest/codex-plugin-agy). See [NOTICE](./NOTICE).
