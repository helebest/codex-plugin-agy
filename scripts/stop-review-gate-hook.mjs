#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { interruptAppServerTurn } from "./lib/codex.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { generateJobId, getConfig, isActiveJobStatus, listJobs, transitionJob } from "./lib/state.mjs";
import { readStoredJob, sortJobsNewestFirst } from "./lib/job-control.mjs";
import { nowIso, SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const DEFAULT_STOP_HOOK_TIMEOUT_MS = 870 * 1000;
const MAX_STOP_HOOK_TIMEOUT_MS = DEFAULT_STOP_HOOK_TIMEOUT_MS;
const STOP_HOOK_TIMEOUT_ENV = "CODEX_COMPANION_STOP_HOOK_TIMEOUT_MS";
const MAX_STOP_CONTINUATIONS = 3;
const MAX_TRANSCRIPT_READ_BYTES = 2 * 1024 * 1024;
const CLEANUP_INTERRUPT_TIMEOUT_MS = 2_000;
const CLEANUP_EXIT_GRACE_MS = 1_500;
const CLEANUP_KILL_GRACE_MS = 500;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
let decisionEmitted = false;

function resolveStopHookTimeoutMs() {
  const raw = process.env[STOP_HOOK_TIMEOUT_ENV];
  if (raw != null && String(raw).trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(Math.floor(parsed), MAX_STOP_HOOK_TIMEOUT_MS);
    }
  }
  return DEFAULT_STOP_HOOK_TIMEOUT_MS;
}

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
  return jobs.filter((job) => job.sessionId === sessionId || !job.sessionId);
}

function readBoundedTailUtf8(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, "utf8");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const offset = Math.max(0, stat.size - maxBytes);
    let totalRead = 0;
    while (totalRead < maxBytes) {
      const readNow = fs.readSync(fd, buffer, totalRead, maxBytes - totalRead, offset + totalRead);
      if (readNow === 0) {
        break;
      }
      totalRead += readNow;
    }
    return buffer.subarray(0, totalRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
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
    const lines = readBoundedTailUtf8(transcriptPath, MAX_TRANSCRIPT_READ_BYTES).split(/\r?\n/);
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

function checkCodexAvailabilityWithinDeadline(cwd, deadlineMs) {
  const versionRemaining = deadlineMs - Date.now();
  if (versionRemaining <= 0) {
    return {
      available: false,
      timedOut: true,
      detail: "deadline exceeded before Codex availability check"
    };
  }
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd, timeout: versionRemaining });
  if (!versionStatus.available) {
    return {
      available: false,
      timedOut: /ETIMEDOUT|timed out/i.test(versionStatus.detail ?? ""),
      detail: versionStatus.detail
    };
  }

  const appServerRemaining = deadlineMs - Date.now();
  if (appServerRemaining <= 0) {
    return {
      available: false,
      timedOut: true,
      detail: "deadline exceeded during Codex availability check"
    };
  }
  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], {
    cwd,
    timeout: appServerRemaining
  });
  if (!appServerStatus.available) {
    return {
      available: false,
      timedOut: /ETIMEDOUT|timed out/i.test(appServerStatus.detail ?? ""),
      detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    timedOut: false,
    detail: `${versionStatus.detail}; advanced runtime available`
  };
}

function buildSetupNote(cwd, deadlineMs) {
  const availability = checkCodexAvailabilityWithinDeadline(cwd, deadlineMs);
  if (availability.available) {
    return null;
  }
  if (availability.timedOut) {
    return "The stop-time Codex review gate timed out while checking Codex availability; allowing stop (fail-open).";
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex-setup.`;
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      decision: "allow",
      reason: null,
      note: "The stop-time Codex review task returned no final output; allowing stop (fail-open). Run /codex-review --wait manually if needed."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { decision: "allow", reason: null, note: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      decision: "continue",
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`,
      note: null
    };
  }

  return {
    decision: "allow",
    reason: null,
    note: "The stop-time Codex review task returned an unexpected answer; allowing stop (fail-open). Run /codex-review --wait manually if needed."
  };
}

function sleepUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
}

function forceKillChildTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      terminateProcessTree(pid);
    } catch {
      // Best-effort forced cleanup.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function finalizeOrphanedGateJob(workspaceRoot, cwd, gateJobId, errorMessage, options = {}) {
  let latestJob = null;
  let storedJob = null;
  try {
    latestJob = listJobs(workspaceRoot).find((entry) => entry.id === gateJobId) ?? null;
    storedJob = readStoredJob(workspaceRoot, gateJobId);
  } catch {
    return;
  }

  if (!latestJob || !isActiveJobStatus(latestJob.status)) {
    return;
  }

  const threadId = storedJob?.threadId ?? latestJob.threadId ?? null;
  const turnId = storedJob?.turnId ?? latestJob.turnId ?? null;
  const alreadyInterruptedSameTurn =
    options.skipInterrupt === true ||
    (Boolean(options.interruptedThreadId && options.interruptedTurnId) &&
      options.interruptedThreadId === threadId &&
      options.interruptedTurnId === turnId);
  if (!alreadyInterruptedSameTurn && threadId && turnId) {
    try {
      await Promise.race([
        interruptAppServerTurn(cwd, { threadId, turnId }),
        sleepUnref(CLEANUP_INTERRUPT_TIMEOUT_MS)
      ]);
    } catch {
      // Best-effort turn interrupt during fail-open cleanup.
    }
  }

  const completedAt = nowIso();
  const failurePatch = {
    status: "failed",
    phase: "failed",
    pid: null,
    errorMessage,
    completedAt
  };
  try {
    transitionJob(workspaceRoot, gateJobId, {
      allowedFromStatuses: ["queued", "running"],
      patch: failurePatch,
      mutateStoredJob(existing) {
        if (!existing || !isActiveJobStatus(existing.status)) {
          return null;
        }
        const { request: _droppedRequest, ...base } = existing;
        return {
          ...base,
          ...failurePatch
        };
      }
    });
  } catch {
    // Best-effort state cleanup.
  }
}

async function runStopReview(
  cwd,
  workspaceRoot,
  input = {},
  sessionId = null,
  deadlineMs = Date.now() + DEFAULT_STOP_HOOK_TIMEOUT_MS
) {
  if (deadlineMs - Date.now() <= 0) {
    return {
      decision: "allow",
      reason: null,
      note: "The stop-time Codex review gate reached its deadline before launching Codex; allowing stop (fail-open)."
    };
  }

  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return {
      decision: "allow",
      reason: null,
      note: "The stop-time Codex review gate reached its deadline before launching Codex; allowing stop (fail-open)."
    };
  }

  const gateJobId = generateJobId("stop-gate");
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };

  const child = spawn(
    process.execPath,
    [scriptPath, "task", "--stop-gate", "--job-id", gateJobId, "--json"],
    {
      cwd,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    }
  );

  let stdout = "";
  let stderr = "";
  let spawnError = null;
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let timedOut = false;

  const exitPromise = new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
      exited = true;
      resolve();
    });
    child.once("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      exited = true;
      resolve();
    });
  });

  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin?.on("error", () => {
    // Ignore EPIPE if child exits before consuming stdin.
  });
  child.stdin?.end(prompt, "utf8");

  let timeoutTimer = null;
  const timeoutPromise = new Promise((resolve) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, remainingMs);
  });

  await Promise.race([exitPromise, timeoutPromise]);
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
  }

  if (timedOut && !exited) {
    // Best-effort interrupt of any active turn before killing the child process tree.
    let activeJob = null;
    let activeStored = null;
    try {
      activeJob = listJobs(workspaceRoot).find((entry) => entry.id === gateJobId) ?? null;
      activeStored = readStoredJob(workspaceRoot, gateJobId);
    } catch {
      // Ignore read errors during timeout teardown.
    }
    const threadId = activeStored?.threadId ?? activeJob?.threadId ?? null;
    const turnId = activeStored?.turnId ?? activeJob?.turnId ?? null;
    if (threadId && turnId) {
      try {
        await Promise.race([
          interruptAppServerTurn(cwd, { threadId, turnId }),
          sleepUnref(CLEANUP_INTERRUPT_TIMEOUT_MS)
        ]);
      } catch {
        // Ignore interrupt failure during timeout teardown.
      }
    }

    if (Number.isInteger(child.pid) && child.pid > 0) {
      try {
        terminateProcessTree(child.pid);
      } catch {
        // Ignore termination errors; escalate below if still alive.
      }
      await Promise.race([exitPromise, sleepUnref(CLEANUP_EXIT_GRACE_MS)]);
      if (!exited) {
        forceKillChildTree(child.pid);
        await Promise.race([exitPromise, sleepUnref(CLEANUP_KILL_GRACE_MS)]);
      }
    }

    // Detach child handles so an unexited child or inherited grandchild pipe never keeps the Stop hook alive.
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref?.();

    await finalizeOrphanedGateJob(
      workspaceRoot,
      cwd,
      gateJobId,
      "Stop-time review gate timed out.",
      {
        interruptedThreadId: threadId,
        interruptedTurnId: turnId
      }
    );

    return {
      decision: "allow",
      reason: null,
      note: "The stop-time Codex review task timed out; allowing stop (fail-open). Run /codex-review --wait manually if needed."
    };
  }

  if (spawnError || exitSignal || exitCode !== 0) {
    await finalizeOrphanedGateJob(
      workspaceRoot,
      cwd,
      gateJobId,
      exitSignal
        ? `Stop-time review gate terminated by ${exitSignal}.`
        : spawnError?.message || `Stop-time review gate exited with status ${exitCode}.`
    );
    const detail = String(stderr || stdout || spawnError?.message || "").trim();
    return {
      decision: "allow",
      reason: null,
      note: detail
        ? `The stop-time Codex review task failed (${detail}); allowing stop (fail-open).`
        : "The stop-time Codex review task failed; allowing stop (fail-open). Run /codex-review --wait manually if needed."
    };
  }

  try {
    const payload = JSON.parse(stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      decision: "allow",
      reason: null,
      note: "The stop-time Codex review task returned invalid JSON; allowing stop (fail-open). Run /codex-review --wait manually if needed."
    };
  }
}

async function main() {
  const deadlineMs = Date.now() + resolveStopHookTimeoutMs();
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

  if (input.terminationReason !== "NO_TOOL_CALL") {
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

  const setupNote = buildSetupNote(cwd, deadlineMs);
  if (setupNote) {
    logNote(setupNote);
    logNote(runningTaskNote);
    emitDecision({ decision: "allow" });
    return;
  }

  const review = await runStopReview(cwd, workspaceRoot, input, sessionId, deadlineMs);
  if (review.decision === "continue") {
    emitDecision({
      decision: "continue",
      reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
    });
    return;
  }

  logNote(review.note);
  logNote(runningTaskNote);
  emitDecision({ decision: "allow" });
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  logNote(message);
  if (!decisionEmitted) {
    emitDecision({ decision: "allow" });
  }
});
