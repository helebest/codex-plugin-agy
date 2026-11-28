---
name: codex-status
description: >-
  Show active and recent Codex background jobs and stop-time review gate status for the current repository.
  Use when the user invokes /codex-status or asks for progress on running Codex reviews or tasks.
---

# Codex Status

Inspect active and recent Codex companion jobs for the current repository.

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** path in `run_command`: `node "<plugin_root>/scripts/codex-companion.mjs" status ...`.
- **Never** use shell variables (`$VAR`, `${VAR}`), command substitutions (`$(...)`), or command chaining (`&&`, `;`).
- Run with `BypassSandbox: true` (`WaitMsBeforeAsync: 5000`, or `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 600` when `--wait` is passed).
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument (never via shell variable expansion).

## Execution

Forward optional arguments (`[job-id] [--wait] [--timeout-ms <ms>] [--all]`) to:

```text
node "<plugin_root>/scripts/codex-companion.mjs" status <forwarded arguments>
```

## Output Rules

- If **no job ID** was passed:
  - Render the command output as a single compact Markdown table for the session's active and recent runs, preserving job ID, kind, status, phase, elapsed or duration, Codex session ID, summary, and follow-up commands (`/codex-status`, `/codex-cancel`, `/codex-result`).
  - Keep it concise without progress logs or extra prose outside the table (note review-gate status briefly only if enabled).
- If a **job ID** was passed:
  - Present the full command output verbatim without summarizing or condensing it.
