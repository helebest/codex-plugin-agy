---
name: codex-adversarial-review
description: >-
  Run a steerable adversarial OpenAI Codex review that challenges design choices, assumptions, and failure modes.
  Use when the user invokes /codex-adversarial-review or asks Codex to pressure-test an implementation or architecture.
---

# Codex Adversarial Review

Run a steerable challenge review (`scripts/codex-companion.mjs adversarial-review`) that questions implementation direction, assumptions, tradeoffs, and real-world failure modes.

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** path in `run_command`: `node "<plugin_root>/scripts/codex-companion.mjs" adversarial-review ...`.
- **Never** use shell variables (`$VAR`, `${VAR}`), command substitutions (`$(...)`), or command chaining (`&&`, `;`) so Antigravity's **Always Allow** prefix matching stays active.
- Run read-only git sizing commands with `BypassSandbox: false`.
- Run `node "<plugin_root>/scripts/codex-companion.mjs" ...` with `BypassSandbox: true`.
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument (never via shell variable expansion).

## Argument & Targeting Rules

- Supported syntax: `[--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|spark>] [focus ...]`.
- Uses the same target selection as `/codex-review` (does not support `--scope staged` or `--scope unstaged`).
- Unlike `/codex-review`, custom focus text after flags is supported and must be preserved intact without weakening the adversarial framing.

## Execution Mode Selection

1. **Headless single-shot CLI (`agy -p`)**:
   - Skip `ask_question` and run in the **Foreground Flow**, waiting for completion in the same turn.
2. **Interactive (Antigravity Desktop / IDE / `agy` TUI)**:
   - If `--wait` is present -> **Foreground Flow**.
   - If `--background` is present -> **Background Flow** (strip `--background` when invoking `codex-companion.mjs` so Antigravity's native Background Tasks tracks it and wakes up automatically).
   - Otherwise, inspect diff size in standard sandbox (`BypassSandbox: false`) with individual commands (no `&&`):
     - Working-tree / auto: `git status --short --untracked-files=all`, `git diff --shortstat --cached`, `git diff --shortstat`.
     - Branch: `git diff --shortstat <base>...HEAD`.
     - Treat untracked files or directories as reviewable work. Recommend waiting only when clearly tiny (1–2 files); otherwise recommend background.
   - Call `ask_question` once with two options, placing the recommended option first and prefixing it with `(Recommended)`:
     - If waiting is recommended: `(Recommended) Wait for results` and `Run in background`.
     - If background is recommended: `(Recommended) Run in background` and `Wait for results`.

## Execution Flows

### Foreground Flow

- Run with `BypassSandbox: true`, `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600`:
  ```text
  node "<plugin_root>/scripts/codex-companion.mjs" adversarial-review <preserved flags and focus text without --background>
  ```
- If it transitions to background after 10s, stop calling tools and wait for completion notification.

### Background Flow (Interactive Only)

- Strip `--background` and run with `BypassSandbox: true`, `WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 600`:
  ```text
  node "<plugin_root>/scripts/codex-companion.mjs" adversarial-review <preserved flags and focus text without --background/--wait>
  ```
- Tell the user briefly that the Codex adversarial review started in the background (Antigravity will notify automatically when complete; check `/codex-status` or cancel with `/codex-cancel`) and end your turn.

## Result-Handling & Review-Only Guardrail

- Return Codex's output **verbatim**, preserving verdict, summary, severity ordering of findings, exact file paths and line numbers, recommendations, and next steps.
- Preserve evidence boundaries (observed facts vs inferences or open questions).
- If there are no findings, say so explicitly and keep any residual-risk note brief.
- If the helper reports malformed output, runtime failure, or missing auth, present the actionable stderr lines and direct to `/codex-setup` without guessing.
- **CRITICAL — STOP AFTER REVIEW**: After presenting the review findings, **STOP**. Do NOT modify any code, apply patches, or suggest you are about to make changes unless the user explicitly tells you which findings to fix.
