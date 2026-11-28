---
name: codex-rescue
description: >-
  Delegate debugging, investigation, research, or explicit fix tasks to Codex via the codex-rescue subagent.
  Use when the user invokes /codex-rescue or asks Codex to investigate, fix, or continue a prior task.
---

# Codex Rescue

Delegate investigation, diagnosis, research, or fix requests to Codex through the native `codex-rescue` subagent.

## Path & Command Rules

- Derive `<plugin_root>` as the directory **two levels above** this skill's `SKILL.md` path shown in `<skills>`.
- Always pass a **literal** `<plugin_root>` path in `run_command` and in the `codex-rescue` subagent prompt (no `$VAR`, no `$(...)`, no `&&`/`;` chaining).
- Run `codex-companion.mjs` calls with `BypassSandbox: true`.
- When `Conversation ID` is present in `<user_information>`, pass `--session-id "<Conversation ID>"` as a literal argument to `codex-companion.mjs` and include the literal `Conversation ID` in the `codex-rescue` subagent prompt.

## Argument Parsing & Resume Check

1. Parse optional controls from the user request: `[--background|--wait] [--resume|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh>] [task text]`.
2. If the user supplied no task text and no `--resume`, ask what Codex should investigate or fix and stop.
3. If neither `--resume` nor `--fresh` was provided, check for a resumable thread from the current session before launching the subagent:
   ```text
   node "<plugin_root>/scripts/codex-companion.mjs" task-resume-candidate --json
   ```
   (`BypassSandbox: true`, `WaitMsBeforeAsync: 5000`).
   - If the command fails due to missing Codex CLI or authentication, stop and direct the user to `/codex-setup`.
   - If `available: true` in an **interactive** session, call `ask_question` once with two options, prefixing the recommended option with `(Recommended)`:
     - If the prompt is clearly a follow-up ("continue", "keep going", "resume", "apply the top fix", "dig deeper"), put `(Recommended) Continue current Codex thread` first and `Start a new Codex thread` second.
     - Otherwise put `(Recommended) Start a new Codex thread` first and `Continue current Codex thread` second.
     - Append `--resume` or `--fresh` based on the user's answer.
   - In **headless `agy -p`** mode, skip `ask_question`; add `--resume` only if the user explicitly asked to continue prior work, otherwise add `--fresh`.

## Delegating to `codex-rescue`

- Invoke the `codex-rescue` subagent via `invoke_subagent`:
  - `TypeName`: `"codex-rescue"`
  - `Role`: `"Codex Rescue Agent"`
  - `Prompt`: include literal `<plugin_root>`, `<Artifact Directory Path>` (if available in context, for temporary `--prompt-file` staging), the preserved runtime flags (`--resume`/`--fresh`, `--model`, `--effort`), whether read-only was requested, and the user's task text verbatim.
- Do not instruct `codex-rescue` to inspect files itself, poll `/codex-status`, fetch `/codex-result`, or cancel jobs.
- **Execution waiting**:
  - In **foreground (`--wait` or default, and always in `agy -p`)**: stop calling tools after invoking `codex-rescue` so Antigravity wakes you up when `codex-rescue` sends back its result via `send_message`, then present Codex's output to the user.
  - In **explicit `--background` mode (interactive only)**: inform the user that `codex-rescue` was launched in the background and will deliver Codex's result when ready (or check `/codex-status` / `/codex-cancel`) and end your turn.

## Result-Handling & Failure Guardrail

- Return Codex's output **verbatim**, preserving touched files, observed facts vs inferences, open questions, and next steps without paraphrasing or adding extra commentary.
- If `codex-rescue` reports that Codex failed, timed out, or could not be invoked, report the exact failure and direct the user to `/codex-setup`.
- **CRITICAL**: Never convert a failed or skipped Codex rescue run into an independent implementation attempt or substitute answer of your own.
