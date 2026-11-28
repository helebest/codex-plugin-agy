---
name: codex-setup
description: >-
  Verify local Codex CLI installation and authentication, optionally install Codex, or toggle the stop-time review gate.
  Use when the user invokes /codex-setup or asks to configure or troubleshoot Codex readiness.
---

# Codex Setup

Check whether the local `codex` CLI and authentication are ready, and optionally enable or disable the stop-time review gate.

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** path in `run_command`: `node "<plugin_root>/scripts/codex-companion.mjs" setup --json ...`.
- **Never** use shell variables (`$VAR`, `${VAR}`), command substitutions (`$(...)`), or command chaining (`&&`, `;`).
- Run `codex-companion.mjs` and `npm install` commands with `BypassSandbox: true`.
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument (never via shell variable expansion).

## Steps

1. Run setup diagnostics (`BypassSandbox: true`, `WaitMsBeforeAsync: 5000`), forwarding `--enable-review-gate` or `--disable-review-gate` if requested:
   ```text
   node "<plugin_root>/scripts/codex-companion.mjs" setup --json
   ```
2. If the JSON report shows `codex.available === false` and `npm.available === true`:
   - In **interactive** mode: call `ask_question` once with:
     - `(Recommended) Install Codex`
     - `Skip for now`
   - If the user chooses install, run:
     ```text
     npm install -g @openai/codex
     ```
     (`BypassSandbox: true`, `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 300`), then rerun `node "<plugin_root>/scripts/codex-companion.mjs" setup --json`.
   - In **headless `agy -p`** mode: skip `ask_question` and include the manual install instruction `npm install -g @openai/codex`.
3. If `codex.available === true` or `npm.available === false`, do not ask about installation.

## Output Rules

- Present the setup check summary clearly (node, npm, codex, auth, session runtime, review gate status, actions taken, and next steps).
- If Codex is installed but not authenticated, preserve the guidance to run `codex login` (or `codex login --device-auth` / `codex login --with-api-key` if browser login is unavailable).
