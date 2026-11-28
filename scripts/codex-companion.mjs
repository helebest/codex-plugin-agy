#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  buildPersistentTaskThreadName,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  interruptAppServerTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAppServerReview,
  runAppServerTurn
} from "./lib/codex.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import {
  binaryAvailable,
  isProcessAlive,
  terminateProcessTree,
  verifyProcessIdentity,
  waitForProcessExit
} from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  assertValidJobId,
  claimQueuedJob,
  generateJobId,
  getConfig,
  isActiveJobStatus,
  listJobs,
  resolveJobLogFile,
  setConfig,
  transitionJob,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult,
  validateReviewResultSchema
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--session-id <id>] [--json]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|spark>] [--session-id <id>] [--json]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|spark>] [--session-id <id>] [--json] [focus text]",
      "  node scripts/codex-companion.mjs task [--background] [--write] [--resume-last|--resume|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh>] [--prompt-file <path>] [--session-id <id>] [--json] [prompt]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--wait] [--session-id <id>] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--session-id <id>] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--session-id <id>] [--json]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh.`
    );
  }
  return normalized;
}

function normalizeArgv(argv, options = {}) {
  if (!options.allowLegacyRawArgs || argv.length !== 1) {
    return argv;
  }
  const [raw] = argv;
  if (!raw || !raw.trim()) {
    return [];
  }
  const trimmed = raw.trim();
  if (/^--?[a-zA-Z]/.test(trimmed) && /\s/.test(trimmed)) {
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  const baseValueOptions = ["cwd", "session-id"];
  const mergedValueOptions = [...new Set([...baseValueOptions, ...(config.valueOptions ?? [])])];
  return parseArgs(normalizeArgv(argv, { allowLegacyRawArgs: Boolean(config.allowLegacyRawArgs) }), {
    ...config,
    valueOptions: mergedValueOptions,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function resolveSessionId(options = {}) {
  const explicit = typeof options["session-id"] === "string" ? options["session-id"].trim() : "";
  return explicit || process.env[SESSION_ID_ENV] || null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `codex login`.");
    nextSteps.push("If browser login is blocked, retry with `codex login --device-auth` or `codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex-setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex-setup`.");
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex-review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex-adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex-review` target is not supported by the built-in reviewer. Retry with `/codex-adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function filterJobsForCurrentSession(jobs, sessionId) {
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function isResumableTaskJob(job) {
  if (!job || job.jobClass !== "task") {
    return false;
  }
  if (job.resumable === false || job.kind === "stop-review-gate" || job.title === "Codex Stop Gate Review") {
    return false;
  }
  return true;
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        isResumableTaskJob(job) &&
        job.threadId &&
        !isActiveJobStatus(job.status)
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = options.sessionId ?? resolveSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentSession(jobs, sessionId);
  const activeTask = visibleJobs.find((job) => isResumableTaskJob(job) && isActiveJobStatus(job.status));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex-status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const validationError = parsed.parsed ? validateReviewResultSchema(parsed.parsed) : null;
  const schemaValid = Boolean(parsed.parsed && !parsed.parseError && !validationError);
  const exitStatus = result.status !== 0 ? result.status : schemaValid ? 0 : 1;
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: schemaValid ? parsed.parsed : parsed.parsed,
    schemaValid,
    validationError,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary: schemaValid
      ? parsed.parsed.summary
      : validationError ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast,
    stopGate: Boolean(request.stopGate)
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId,
      sessionId: request.sessionId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const persistThread = !taskMetadata.isStopGate;
  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    onProgress: request.onProgress,
    persistThread,
    threadName:
      !persistThread || resumeThreadId
        ? null
        : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: taskMetadata.jobClass,
    write: Boolean(request.write)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false, stopGate = false }) {
  if (stopGate) {
    return {
      isStopGate: true,
      prefix: "stop-gate",
      kind: "stop-review-gate",
      jobClass: "stop-gate",
      resumable: false,
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Antigravity turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    isStopGate: false,
    prefix: "task",
    kind: "task",
    jobClass: "task",
    resumable: true,
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedJobLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex-status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "stop-review-gate") {
    return "stop-gate";
  }
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({
  id = null,
  prefix,
  kind,
  title,
  workspaceRoot,
  jobClass,
  summary,
  write = false,
  resumable = false,
  sessionId = null
}) {
  return createJobRecord(
    {
      id: id ? assertValidJobId(id) : generateJobId(prefix),
      kind,
      kindLabel: getJobKindLabel(kind, jobClass),
      title,
      workspaceRoot,
      jobClass,
      summary,
      write,
      resumable
    },
    { sessionId }
  );
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write, sessionId = null, id = null) {
  return createCompanionJob({
    id,
    prefix: taskMetadata.prefix,
    kind: taskMetadata.kind,
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: taskMetadata.jobClass,
    summary: taskMetadata.summary,
    write,
    resumable: taskMetadata.resumable,
    sessionId
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, stopGate = false, jobId, sessionId }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    stopGate,
    jobId,
    sessionId
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

function buildCurrentProcessIdentity({ subcommand = null, jobId, mode, cmdlineHasJobId = false }) {
  return {
    script: "codex-companion.mjs",
    subcommand,
    jobId,
    mode,
    ...(cmdlineHasJobId ? { cmdlineHasJobId: true } : {}),
    processName: path.basename(process.execPath).replace(/\.exe$/i, ""),
    processStartTimeMs: Math.round(Date.now() - process.uptime() * 1000)
  };
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), {
    logFile,
    processIdentity: buildCurrentProcessIdentity({
      subcommand: options.subcommand ?? null,
      jobId: job.id,
      mode: "foreground",
      cmdlineHasJobId: Boolean(options.cmdlineHasJobId)
    })
  });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedWorker(workerSubcommand, cwd, jobId, sessionId = null) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };
  const child = spawn(process.execPath, [scriptPath, workerSubcommand, "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: childEnv,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

function enqueueBackgroundJob(workerSubcommand, cwd, job, request, sessionId = null) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const processIdentity = {
    script: "codex-companion.mjs",
    subcommand: workerSubcommand,
    jobId: job.id,
    mode: "worker",
    processName: path.basename(process.execPath).replace(/\.exe$/i, ""),
    processStartTimeMs: Date.now()
  };
  const indexRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    processIdentity,
    logFile
  };
  const queuedStoredRecord = {
    ...indexRecord,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedStoredRecord);
  upsertJob(job.workspaceRoot, indexRecord);

  const child = spawnDetachedWorker(workerSubcommand, cwd, job.id, sessionId);
  if (Number.isInteger(child.pid) && child.pid > 0) {
    transitionJob(job.workspaceRoot, job.id, {
      allowedFromStatuses: ["queued"],
      patch: { pid: child.pid },
      mutateStoredJob(existingStored) {
        if (!existingStored || existingStored.status !== "queued") {
          return null;
        }
        return {
          ...existingStored,
          pid: child.pid
        };
      }
    });
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function runStoredWorker(argv, workerName, expectedJobClass, runExecution) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["job-id"]
  });

  if (!options["job-id"]) {
    throw new Error(`Missing required --job-id for ${workerName}.`);
  }

  const jobId = assertValidJobId(options["job-id"]);
  const workspaceRoot = resolveCommandWorkspace(options);
  const processIdentity = buildCurrentProcessIdentity({
    subcommand: workerName,
    jobId,
    mode: "worker"
  });

  const claim = claimQueuedJob(workspaceRoot, jobId, {
    expectedJobClass,
    patch: { processIdentity }
  });
  if (!claim.claimed) {
    throw new Error(`Cannot execute ${workerName} for job ${jobId} (${claim.reason}).`);
  }

  const request = claim.request;
  const trustedCwd =
    typeof request.cwd === "string" && request.cwd && resolveWorkspaceRoot(request.cwd) === workspaceRoot
      ? request.cwd
      : workspaceRoot;
  const trustedRequest = {
    ...request,
    cwd: trustedCwd,
    jobId
  };

  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  const { progress } = createTrackedProgress(
    {
      ...claim.job,
      workspaceRoot
    },
    {
      logFile
    }
  );
  await runTrackedJob(
    {
      ...claim.job,
      workspaceRoot,
      logFile
    },
    () => runExecution(trustedRequest, progress),
    { logFile, alreadyClaimed: true, processIdentity }
  );
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    allowLegacyRawArgs: Boolean(config.allowLegacyRawArgs),
    valueOptions: ["base", "scope", "model"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  if (options.background && options.wait) {
    throw new Error("Choose either --wait or --background.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = resolveSessionId(options);
  const model = normalizeRequestedModel(options.model);
  const focusText = positionals.join(" ").trim();

  ensureCodexAvailable(cwd);
  ensureGitRepository(cwd);

  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary,
    resumable: false,
    sessionId
  });

  if (options.background) {
    const request = {
      cwd,
      base: options.base ?? null,
      scope: options.scope ?? null,
      model,
      focusText,
      reviewName: config.reviewName,
      jobId: job.id
    };
    const { payload } = enqueueBackgroundJob("review-worker", cwd, job, request, sessionId);
    outputCommandResult(payload, renderQueuedJobLaunch(payload), options.json);
    return;
  }

  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        model,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json, subcommand: config.reviewName === "Adversarial Review" ? "adversarial-review" : "review" }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    allowLegacyRawArgs: true,
    validateRequest: validateNativeReviewRequest
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "prompt-file", "job-id"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "stop-gate"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = resolveSessionId(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const stopGate = Boolean(options["stop-gate"]);
  if (stopGate && options.background) {
    throw new Error("--stop-gate cannot be combined with --background.");
  }
  if (stopGate && resumeLast) {
    throw new Error("--stop-gate cannot be combined with --resume/--resume-last.");
  }
  const requestedJobId = options["job-id"] ? assertValidJobId(options["job-id"]) : null;
  if (requestedJobId && !stopGate) {
    throw new Error("--job-id is only supported with --stop-gate.");
  }

  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast,
    stopGate
  });

  if (options.background) {
    ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write, sessionId);
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      stopGate: taskMetadata.isStopGate,
      jobId: job.id,
      sessionId
    });
    const { payload } = enqueueBackgroundJob("task-worker", cwd, job, request, sessionId);
    outputCommandResult(payload, renderQueuedJobLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write, sessionId, requestedJobId);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        stopGate: taskMetadata.isStopGate,
        jobId: job.id,
        sessionId,
        onProgress: progress
      }),
    { json: options.json, subcommand: "task", cmdlineHasJobId: Boolean(requestedJobId) }
  );
}

async function handleTaskWorker(argv) {
  await runStoredWorker(argv, "task-worker", "task", (request, progress) =>
    executeTaskRun({
      ...request,
      onProgress: progress
    })
  );
}

async function handleReviewWorker(argv) {
  await runStoredWorker(argv, "review-worker", "review", (request, progress) =>
    executeReviewRun({
      ...request,
      onProgress: progress
    })
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const sessionId = resolveSessionId(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all, sessionId });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const sessionId = resolveSessionId(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference, { sessionId });
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    booleanOptions: ["json"]
  });

  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = resolveSessionId(options);
  const jobs = filterJobsForCurrentSession(sortJobsNewestFirst(listJobs(workspaceRoot)), sessionId);
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const sessionId = resolveSessionId(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env, sessionId });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAppServerTurn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  // Re-read latest job state after awaiting turn/interrupt to avoid stale PID or overwriting terminal state.
  let latestJob = listJobs(workspaceRoot).find((entry) => entry.id === job.id) ?? job;
  const latestStored = readStoredJob(workspaceRoot, job.id) ?? existing;

  if (!isActiveJobStatus(latestJob.status)) {
    const payload = {
      jobId: latestJob.id,
      status: latestJob.status,
      title: latestJob.title,
      alreadyFinished: true,
      terminationConfirmed: false,
      turnInterruptAttempted: interrupt.attempted,
      turnInterrupted: interrupt.interrupted
    };
    outputCommandResult(payload, renderCancelReport(latestJob, { alreadyFinished: true }), options.json);
    return;
  }

  const targetPid = Number.isInteger(latestJob.pid) && latestJob.pid > 0
    ? latestJob.pid
    : Number.isInteger(latestStored.pid) && latestStored.pid > 0
      ? latestStored.pid
      : null;

  let terminationConfirmed = true;
  let processTerminated = false;
  let signalDelivered = false;
  let pidIdentityMismatch = false;
  let cancelDetail = null;

  if (targetPid !== null) {
    const identity = latestJob.processIdentity ?? latestStored.processIdentity ?? null;
    const identityCheck = verifyProcessIdentity(targetPid, identity);

    if (!identityCheck.alive) {
      terminationConfirmed = true;
      cancelDetail = `Worker process ${targetPid} had already exited.`;
    } else if (identityCheck.verified === false) {
      pidIdentityMismatch = true;
      terminationConfirmed = true;
      cancelDetail = `Skipped killing PID ${targetPid} because it now belongs to a different process.`;
      appendLogLine(latestJob.logFile ?? job.logFile, cancelDetail);
    } else if (identityCheck.verified !== true) {
      terminationConfirmed = false;
      processTerminated = false;
      cancelDetail = `Skipped killing PID ${targetPid} because process identity could not be verified (${identityCheck.reason}).`;
      appendLogLine(latestJob.logFile ?? job.logFile, cancelDetail);
    } else {
      try {
        const killOutcome = terminateProcessTree(targetPid);
        signalDelivered = Boolean(killOutcome.delivered);
        const exited = await waitForProcessExit(targetPid, { timeoutMs: 1_500, pollIntervalMs: 40 });
        if (exited) {
          processTerminated = true;
          terminationConfirmed = true;
        } else {
          processTerminated = false;
          terminationConfirmed = false;
          cancelDetail = signalDelivered
            ? `Sent termination signal to PID ${targetPid}, but the process is still running.`
            : `Unable to confirm termination of PID ${targetPid}.`;
          appendLogLine(latestJob.logFile ?? job.logFile, cancelDetail);
        }
      } catch (error) {
        terminationConfirmed = false;
        processTerminated = false;
        cancelDetail = `Failed to terminate PID ${targetPid}: ${error instanceof Error ? error.message : String(error)}`;
        appendLogLine(latestJob.logFile ?? job.logFile, cancelDetail);
      }
    }
  }

  const completedAt = nowIso();
  if (!terminationConfirmed) {
    transitionJob(workspaceRoot, job.id, {
      allowedFromStatuses: ["queued", "running"],
      patch: {
        cancelRequestedAt: completedAt
      },
      mutateStoredJob(stored) {
        if (!stored || !isActiveJobStatus(stored.status)) {
          return null;
        }
        return {
          ...stored,
          cancelRequestedAt: completedAt
        };
      }
    });

    const payload = {
      jobId: latestJob.id,
      status: latestJob.status,
      title: latestJob.title,
      cancelRequested: true,
      terminationConfirmed: false,
      signalDelivered,
      processTerminated,
      pidIdentityMismatch,
      detail: cancelDetail,
      turnInterruptAttempted: interrupt.attempted,
      turnInterrupted: interrupt.interrupted
    };
    outputCommandResult(
      payload,
      renderCancelReport(latestJob, { terminationConfirmed: false, detail: cancelDetail }),
      options.json
    );
    process.exitCode = 1;
    return;
  }

  const cancelPatch = {
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };
  const transition = transitionJob(workspaceRoot, job.id, {
    allowedFromStatuses: ["queued", "running"],
    patch: cancelPatch,
    mutateStoredJob(stored) {
      const { request: _droppedRequest, ...base } = stored ?? latestStored;
      return {
        ...base,
        ...latestJob,
        ...cancelPatch,
        cancelledAt: completedAt
      };
    }
  });

  if (!transition.transitioned && transition.job) {
    const payload = {
      jobId: transition.job.id,
      status: transition.job.status,
      title: transition.job.title,
      alreadyFinished: true,
      terminationConfirmed,
      signalDelivered,
      processTerminated,
      pidIdentityMismatch,
      turnInterruptAttempted: interrupt.attempted,
      turnInterrupted: interrupt.interrupted
    };
    outputCommandResult(payload, renderCancelReport(transition.job, { alreadyFinished: true }), options.json);
    return;
  }

  appendLogLine(latestJob.logFile ?? job.logFile, "Cancelled by user.");
  const nextJob = transition.job ?? { ...latestJob, ...cancelPatch };
  const payload = {
    jobId: nextJob.id,
    status: "cancelled",
    title: nextJob.title,
    terminationConfirmed: true,
    signalDelivered,
    processTerminated,
    pidIdentityMismatch,
    ...(cancelDetail ? { detail: cancelDetail } : {}),
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob, { detail: cancelDetail }), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "review-worker":
      await handleReviewWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
