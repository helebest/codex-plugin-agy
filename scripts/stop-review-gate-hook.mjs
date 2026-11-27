#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability } from "./lib/codex.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_STOP_CONTINUATIONS = 3;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
let decisionEmitted = false;

function readHookInput() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logNote("Invalid Stop hook input: expected a JSON object.");
      return {};
    }
    return parsed;
  } catch (error) {
    logNote(`Failed to parse Stop hook input: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

function emitDecision(payload) {
  decisionEmitted = true;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

function resolveHookCwd(input = {}) {
  const workspacePath = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : null;
  return input.cwd || workspacePath || process.cwd();
}

function resolveHookSessionId(input = {}) {
  const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  return conversationId || process.env[SESSION_ID_ENV] || null;
}

function filterJobsForCurrentSession(jobs, sessionId) {
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function extractLastAssistantMessage(input = {}) {
  if (typeof input.lastAssistantMessage === "string" && input.lastAssistantMessage.trim()) {
    return input.lastAssistantMessage.trim();
  }

  const transcriptPath = typeof input.transcriptPath === "string" ? input.transcriptPath.trim() : "";
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return "";
  }

  try {
    const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index].trim();
      if (!line) {
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type === "USER_INPUT" || entry?.source === "USER_EXPLICIT") {
        break;
      }
      if (entry?.source === "MODEL" && entry?.type === "PLANNER_RESPONSE") {
        const response = typeof entry.response === "string" ? entry.response.trim() : "";
        if (response) {
          return response;
        }
        const content = typeof entry.content === "string" ? entry.content.trim() : "";
        if (content) {
          return content;
        }
      }
    }
  } catch {
    return "";
  }

  return "";
}

function buildStopReviewPrompt(input = {}) {
  const lastAssistantMessage = extractLastAssistantMessage(input);
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const agentResponseBlock = lastAssistantMessage
    ? ["Previous Antigravity response:", lastAssistantMessage].join("\n")
    : "";
  return interpolateTemplate(template, {
    AGENT_RESPONSE_BLOCK: agentResponseBlock
  });
}

function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex-setup.`;
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex-review --wait manually or bypass the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex-review --wait manually or bypass the gate."
  };
}

function runStopReview(cwd, input = {}, sessionId = null) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };
  const result = spawnSync(process.execPath, [scriptPath, "task", "--json"], {
    cwd,
    env: childEnv,
    input: prompt,
    encoding: "utf8",
    timeout: STOP_REVIEW_TIMEOUT_MS,
    windowsHide: true
  });

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 15 minutes. Run /codex-review --wait manually or bypass the gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex-review --wait manually or bypass the gate."
    };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex-review --wait manually or bypass the gate."
    };
  }
}

function main() {
  const input = readHookInput();
  const cwd = resolveHookCwd(input);
  const sessionId = resolveHookSessionId(input);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), sessionId));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex-status and use /codex-cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningTaskNote);
    emitDecision({ decision: "allow" });
    return;
  }

  const terminationReason = typeof input.terminationReason === "string" ? input.terminationReason.trim() : "";
  if (terminationReason && terminationReason !== "NO_TOOL_CALL") {
    logNote(runningTaskNote);
    emitDecision({ decision: "allow" });
    return;
  }

  if (input.fullyIdle === false) {
    logNote(runningTaskNote);
    emitDecision({ decision: "allow" });
    return;
  }

  const executionNum = Number(input.executionNum ?? 0);
  if (Number.isFinite(executionNum) && executionNum >= MAX_STOP_CONTINUATIONS) {
    logNote(runningTaskNote);
    emitDecision({ decision: "allow" });
    return;
  }

  const setupNote = buildSetupNote(cwd);
  if (setupNote) {
    logNote(setupNote);
    logNote(runningTaskNote);
    emitDecision({ decision: "allow" });
    return;
  }

  const review = runStopReview(cwd, input, sessionId);
  if (!review.ok) {
    emitDecision({
      decision: "continue",
      reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
    });
    return;
  }

  logNote(runningTaskNote);
  emitDecision({ decision: "allow" });
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  logNote(message);
  if (!decisionEmitted) {
    emitDecision({ decision: "allow" });
  }
}
