---
name: codex-review
description: >-
  Run a read-only OpenAI Codex code review against local uncommitted changes or a base branch.
  Use when the user invokes /codex-review or asks Codex to review their working tree or branch diff.
---

# Codex Review

Run a read-only Codex code review through the shared built-in reviewer (`scripts/codex-companion.mjs review`).

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** path in `run_command`: `node "<plugin_root>/scripts/codex-companion.mjs" review ...`.
- **Never** use shell variables (`$VAR`, `${VAR}`), command substitutions (`$(...)`), or command chaining (`&&`, `;`) so Antigravity's **Always Allow** prefix matching stays active.
- Run read-only git sizing commands with `BypassSandbox: false`.
- Run `node "<plugin_root>/scripts/codex-companion.mjs" ...` with `BypassSandbox: true` (required for `~/.codex` auth and API network access).
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument (never via shell variable expansion).

## Argument & Scope Rules

- Supported flags: `[--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|spark>]`.
- Preserve user flags (`--base`, `--scope`, `--model`), but do not add extra review instructions or rewrite user intent.
- `/codex-review` uses Codex's built-in reviewer and does **not** support custom focus text or `--scope staged` / `--scope unstaged`. If the user wants custom focus or design challenges, guide them to `/codex-adversarial-review`.

## Execution Mode Selection

1. **Headless single-shot CLI (`agy -p`)**:
   - If running non-interactively (`ask_question` unavailable or single-shot `-p` invocation), **skip `ask_question`** and run in the **Foreground Flow** (waiting for completion in the same turn).
2. **Interactive (Antigravity Desktop / IDE / `agy` TUI)**:
   - If `--wait` is present -> **Foreground Flow**.
   - If `--background` is present -> **Background Flow** (strip `--background` when invoking `codex-companion.mjs` so Antigravity's native Background Tasks tracks the process and wakes up automatically on completion).
   - Otherwise, estimate diff size first in standard sandbox (`BypassSandbox: false`) using individual commands (no `&&`):
     - Working-tree / auto review: `git status --short --untracked-files=all`, then `git diff --shortstat --cached`, then `git diff --shortstat`.
     - Explicit branch review (`--base <ref>` or `--scope branch`): `git diff --shortstat <base>...HEAD`.
     - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty. Only conclude there is nothing to review if the relevant working-tree status or branch diff is genuinely empty.
     - Recommend waiting only when clearly tiny (roughly 1–2 files total with no directory-scale changes); otherwise recommend running in the background.
   - Call `ask_question` once with two options, placing the recommended option first and prefixing it with `(Recommended)`:
     - If waiting is recommended: `(Recommended) Wait for results` and `Run in background`.
     - If background is recommended: `(Recommended) Run in background` and `Wait for results`.

## Execution Flows

### Foreground Flow

- Run with `BypassSandbox: true`, `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600`:
  ```text
  node "<plugin_root>/scripts/codex-companion.mjs" review <preserved flags without --background>
  ```
- If it exceeds 10s and transitions to a background task, stop calling tools and wait for the system wakeup notification.

### Background Flow (Interactive Only)

- Strip `--background` from the arguments and run with `BypassSandbox: true`, `WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 600`:
  ```text
  node "<plugin_root>/scripts/codex-companion.mjs" review <preserved flags without --background/--wait>
  ```
- Inform the user briefly that the Codex review started in the background (Antigravity will wake up automatically when it finishes; they can inspect progress via `/codex-status` or stop it via `/codex-cancel`) and end your turn.

## Result-Handling & Review-Only Guardrail

- Return Codex's stdout **verbatim**, preserving verdict, summary, severity ordering, exact file paths and line numbers, and evidence vs inference distinctions.
- If no findings were reported, state that explicitly and keep any residual-risk note brief.
- If the helper reports an error or missing setup/auth, include the most actionable stderr lines and direct the user to `/codex-setup` without guessing.
- **CRITICAL — STOP AFTER REVIEW**: After presenting the review output, **STOP**. Do NOT edit any files, apply patches, or claim you are about to fix issues. Explicitly ask the user which findings, if any, they want fixed before modifying a single file.
