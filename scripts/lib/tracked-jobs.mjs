import fs from "node:fs";
import process from "node:process";

import {
  resolveJobFile,
  resolveJobLogFile,
  transitionJob,
  upsertJob,
  writeJobFile
} from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, { encoding: "utf8", mode: 0o600 });
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(logFile, 0o600);
    } catch {
      // Ignore chmod errors on virtual filesystems.
    }
  }
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = options.sessionId ?? env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (!changed) {
      return;
    }

    transitionJob(workspaceRoot, jobId, {
      allowedFromStatuses: ["queued", "running"],
      patch,
      mutateStoredJob(existingStored) {
        if (!existingStored) {
          return null;
        }
        return {
          ...existingStored,
          ...patch
        };
      }
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    appendLogLine(logFile, event.message);
    appendLogBlock(logFile, event.logTitle, event.logBody);
    onEvent?.(event);
  };
}

export async function runTrackedJob(job, runner, options = {}) {
  const logFile = options.logFile ?? job.logFile ?? null;
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: job.startedAt ?? nowIso(),
    phase: "starting",
    pid: process.pid,
    processIdentity: job.processIdentity ?? options.processIdentity ?? null,
    logFile
  };

  if (!options.alreadyClaimed) {
    writeJobFile(job.workspaceRoot, job.id, runningRecord);
    upsertJob(job.workspaceRoot, runningRecord);
  }

  try {
    const execution = await runner();
    const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
    const completedAt = nowIso();
    const completionPatch = {
      status: completionStatus,
      threadId: execution.threadId ?? null,
      turnId: execution.turnId ?? null,
      summary: execution.summary,
      phase: completionStatus === "completed" ? "done" : "failed",
      pid: null,
      completedAt
    };

    const transition = transitionJob(job.workspaceRoot, job.id, {
      allowedFromStatuses: ["queued", "running"],
      patch: completionPatch,
      mutateStoredJob(existingStored) {
        const { request: _droppedRequest, ...base } = existingStored ?? runningRecord;
        return {
          ...base,
          ...completionPatch,
          result: execution.payload,
          rendered: execution.rendered
        };
      }
    });

    if (transition.transitioned) {
      appendLogBlock(logFile, "Final output", execution.rendered);
    } else if (transition.job?.status === "cancelled") {
      appendLogLine(logFile, "Execution finished after cancellation; preserving cancelled state.");
    }

    return {
      ...execution,
      cancelled: transition.job?.status === "cancelled"
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const completedAt = nowIso();
    const failurePatch = {
      status: "failed",
      phase: "failed",
      pid: null,
      errorMessage,
      completedAt
    };

    const transition = transitionJob(job.workspaceRoot, job.id, {
      allowedFromStatuses: ["queued", "running"],
      patch: failurePatch,
      mutateStoredJob(existingStored) {
        const { request: _droppedRequest, ...base } = existingStored ?? runningRecord;
        return {
          ...base,
          ...failurePatch,
          logFile: logFile ?? base.logFile ?? null
        };
      }
    });

    if (!transition.transitioned && transition.job?.status === "cancelled") {
      appendLogLine(logFile, `Execution stopped after cancellation (${errorMessage}).`);
    }

    throw error;
  }
}
