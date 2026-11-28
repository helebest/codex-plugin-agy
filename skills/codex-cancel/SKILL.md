---
name: codex-cancel
description: >-
  Cancel an active background Codex review or rescue job in the current repository.
  Use when the user invokes /codex-cancel or asks to stop a running Codex job.
---

# Codex Cancel

Interrupt and cancel an active background Codex job for this repository.

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** path in `run_command`: `node "<plugin_root>/scripts/codex-companion.mjs" cancel ...`.
- **Never** use shell variables (`$VAR`, `${VAR}`), command substitutions (`$(...)`), or command chaining (`&&`, `;`).
- Run with `BypassSandbox: true`, `WaitMsBeforeAsync: 5000`.
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument (never via shell variable expansion).

## Execution

Forward optional `[job-id]` to:

```text
node "<plugin_root>/scripts/codex-companion.mjs" cancel <optional job-id>
```

Return the cancellation report and `/codex-status` follow-up clearly.
