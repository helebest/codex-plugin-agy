---
name: codex-result
description: >-
  Retrieve and display the stored final output and Codex session ID for a finished Codex job.
  Use when the user invokes /codex-result or asks to view the output of a completed Codex review or rescue task.
---

# Codex Result

Fetch the stored final output for the latest or specified finished Codex job in this repository.

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** path in `run_command`: `node "<plugin_root>/scripts/codex-companion.mjs" result ...`.
- **Never** use shell variables (`$VAR`, `${VAR}`), command substitutions (`$(...)`), or command chaining (`&&`, `;`).
- Run with `BypassSandbox: true`, `WaitMsBeforeAsync: 5000`.
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument (never via shell variable expansion).

## Execution

Forward optional `[job-id]` to:

```text
node "<plugin_root>/scripts/codex-companion.mjs" result <optional job-id>
```

## Result-Handling & Review-Only Guardrail

- Present the full command output **verbatim**. Do NOT summarize or condense it.
- Preserve every detail:
  - Job ID, status, Codex session ID, and `codex resume <threadId>` command when present (for persistent rescue tasks)
  - Complete result payload (verdict, summary, findings ordered by severity, details, touched files, next steps)
  - File paths and line numbers exactly as reported
  - Evidence boundaries (distinguishing observed facts from inferences or open questions)
  - Any error messages, parse errors, or follow-up commands (`/codex-status`, `/codex-review`)
- **CRITICAL — STOP IF REVIEW RESULT**: If the retrieved output is a code review or adversarial review with findings, **STOP** after presenting it. Do NOT edit any files or suggest you are about to apply fixes unless the user explicitly asks which findings to fix.
