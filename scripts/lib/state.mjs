import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { verifyProcessIdentity } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CODEX_PLUGIN_DATA";
const FALLBACK_PLUGIN_DATA_ENV = "PLUGIN_DATA";
const STATE_LOCK_TIMEOUT_ENV = "CODEX_COMPANION_STATE_LOCK_TIMEOUT_MS";
const STATE_FILE_NAME = "state.json";
const STATE_LOCK_FILE_NAME = ".state.lock";
const STATE_LOCK_RECLAIM_SUFFIX = ".reclaim";
const JOBS_DIR_NAME = "jobs";
const LEGACY_STATE_DIR_NAME = "codex-companion";
const MAX_JOBS = 50;
const STATE_LOCK_TIMEOUT_MS = 10_000;
const STATE_LOCK_CORRUPT_GRACE_MS = 5_000;
const STATE_LOCK_IDENTITY_RECHECK_MS = 30_000;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const ACTIVE_JOB_STATUSES = new Set(["queued", "running"]);
export const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);

const heldLocks = new Map();
const sleepArray = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleepArray, 0, 0, Math.max(1, ms));
}

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isActiveJobStatus(status) {
  return ACTIVE_JOB_STATUSES.has(status);
}

export function isValidJobId(jobId) {
  return typeof jobId === "string" && JOB_ID_PATTERN.test(jobId) && !jobId.includes("..");
}

export function assertValidJobId(jobId) {
  if (!isValidJobId(jobId)) {
    throw new Error(`Invalid job id: ${String(jobId ?? "")}`);
  }
  return jobId;
}

function resolveUserNamespace() {
  if (typeof process.getuid === "function") {
    return `uid-${process.getuid()}`;
  }

  let username = "";
  try {
    username = os.userInfo().username || "";
  } catch {
    username = process.env.USERNAME || process.env.USER || "";
  }
  const normalized = String(username || "user").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

function resolveStateRoot() {
  const pluginDataDir = process.env[PLUGIN_DATA_ENV] || process.env[FALLBACK_PLUGIN_DATA_ENV];
  if (pluginDataDir) {
    return {
      root: path.join(pluginDataDir, "state"),
      isFallback: false
    };
  }
  return {
    root: path.join(os.tmpdir(), `codex-companion-${resolveUserNamespace()}`),
    isFallback: true
  };
}

function validateExistingDirectory(dirPath, { tightenPermissions = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, stat: null };
    }
    throw error;
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink state path: ${dirPath}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(`Refusing to use state directory owned by another user: ${dirPath}`);
    }
    if ((stat.mode & 0o002) !== 0 && !tightenPermissions) {
      throw new Error(`Refusing to use world-writable state directory: ${dirPath}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, 0o700);
    }
  }
  return { exists: true, stat };
}

function validateExistingRegularFile(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, stat: null };
    }
    throw error;
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to use non-regular or symlink state file: ${filePath}`);
  }
  if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Refusing to use state file owned by another user: ${filePath}`);
  }
  return { exists: true, stat };
}

function validateStateDirectoryChain(cwd, { includeJobsDir = false } = {}) {
  const { root } = resolveStateRoot();
  const stateDir = resolveStateDir(cwd);
  const dirs = includeJobsDir ? [root, stateDir, path.join(stateDir, JOBS_DIR_NAME)] : [root, stateDir];

  for (const dirPath of dirs) {
    const check = validateExistingDirectory(dirPath, { tightenPermissions: false });
    if (!check.exists) {
      return { exists: false };
    }
  }
  return { exists: true };
}

function ensurePrivateDirectory(dirPath) {
  const existing = validateExistingDirectory(dirPath, { tightenPermissions: true });
  if (existing.exists) {
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  validateExistingDirectory(dirPath, { tightenPermissions: true });
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors on virtual filesystems.
    }
  }

  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      const retryable =
        process.platform === "win32" &&
        (error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY");
      if (!retryable || attempt === 5) {
        break;
      }
      sleepSync(15 * (attempt + 1));
    }
  }

  try {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  } catch {
    // Ignore cleanup errors.
  }
  throw lastError;
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const { root } = resolveStateRoot();
  return path.join(root, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  const { root } = resolveStateRoot();
  const stateDir = resolveStateDir(cwd);
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  ensurePrivateDirectory(root);
  ensurePrivateDirectory(stateDir);
  ensurePrivateDirectory(jobsDir);
}

function resolveLockTimeoutMs(options = {}) {
  if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    return Math.floor(options.timeoutMs);
  }
  const envRaw = process.env[STATE_LOCK_TIMEOUT_ENV];
  if (envRaw != null && String(envRaw).trim() !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return STATE_LOCK_TIMEOUT_MS;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function createLockToken() {
  return `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}`;
}

function sameFileIdentity(leftStat, rightStat) {
  if (!leftStat || !rightStat) {
    return true;
  }
  if (leftStat.ino && rightStat.ino) {
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  }
  return true;
}

function inspectLockFile(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, stale: false, reason: "missing", pid: null, token: null, stat: null };
    }
    return { exists: true, stale: false, reason: "unreadable", pid: null, token: null, stat: null };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, stale: false, reason: "invalid-type", pid: null, token: null, stat };
  }

  const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, stale: false, reason: "missing", pid: null, token: null, stat: null };
    }
    return { exists: true, stale: false, reason: "unreadable", pid: null, token: null, stat };
  }

  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed) && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const token = typeof parsed.token === "string" && parsed.token ? parsed.token : null;
      if (isPidAlive(parsed.pid)) {
        // Never preempt a live lock holder by age alone; only treat as stale if recorded
        // processIdentity explicitly proves the PID now belongs to a different process.
        if (
          ageMs >= STATE_LOCK_IDENTITY_RECHECK_MS &&
          isPlainObject(parsed.processIdentity) &&
          verifyProcessIdentity(parsed.pid, parsed.processIdentity).verified === false
        ) {
          return { exists: true, stale: true, reason: "pid-reused", pid: parsed.pid, token, stat };
        }
        return { exists: true, stale: false, reason: "live-pid", pid: parsed.pid, token, stat };
      }
      return { exists: true, stale: true, reason: "dead-pid", pid: parsed.pid, token, stat };
    }
  } catch {
    // Partially written or corrupt lock file; wait for grace period before treating as abandoned.
  }

  if (ageMs >= STATE_LOCK_CORRUPT_GRACE_MS) {
    return { exists: true, stale: true, reason: "corrupt-abandoned", pid: null, token: null, stat };
  }
  return { exists: true, stale: false, reason: "initializing", pid: null, token: null, stat };
}

function buildLockProcessIdentity() {
  return {
    processName: path.basename(process.execPath).replace(/\.exe$/i, ""),
    processStartTimeMs: Math.round(Date.now() - process.uptime() * 1000)
  };
}

function writeLockFileExclusive(lockPath, token) {
  const fd = fs.openSync(lockPath, "wx", 0o600);
  let stat = null;
  try {
    const payload = `${JSON.stringify({
      pid: process.pid,
      token,
      createdAt: Date.now(),
      processIdentity: buildLockProcessIdentity()
    })}\n`;
    fs.writeFileSync(fd, payload, "utf8");
    stat = fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return stat;
}

function releaseLockIfOwned(lockPath, expectedToken, expectedStat = null) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return;
  }
  if (!sameFileIdentity(expectedStat, stat)) {
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (parsed?.token !== expectedToken || parsed?.pid !== process.pid) {
      return;
    }
  } catch {
    return;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore missing lock file on release.
  }
}

function tryReclaimStaleLock(lockPath, observed) {
  const reclaimLockPath = `${lockPath}${STATE_LOCK_RECLAIM_SUFFIX}`;
  const reclaimToken = createLockToken();
  let reclaimStat = null;

  try {
    reclaimStat = writeLockFileExclusive(reclaimLockPath, reclaimToken);
  } catch (error) {
    if (error?.code !== "EEXIST") {
      return false;
    }
    // Check whether an older reclaim coordinator crashed without releasing its reclaim lock.
    const existingReclaim = inspectLockFile(reclaimLockPath);
    if (existingReclaim.exists && existingReclaim.stale) {
      try {
        const recheck = inspectLockFile(reclaimLockPath);
        if (
          recheck.exists &&
          recheck.stale &&
          recheck.pid === existingReclaim.pid &&
          recheck.token === existingReclaim.token &&
          sameFileIdentity(existingReclaim.stat, recheck.stat)
        ) {
          fs.unlinkSync(reclaimLockPath);
        }
      } catch {
        // Another contender already cleaned or refreshed the reclaim lock.
      }
    }
    return false;
  }

  try {
    const current = inspectLockFile(lockPath);
    if (!current.exists || !current.stale) {
      return false;
    }
    if (observed?.token && current.token && observed.token !== current.token) {
      return false;
    }
    if (!sameFileIdentity(observed?.stat, current.stat)) {
      return false;
    }
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  } finally {
    releaseLockIfOwned(reclaimLockPath, reclaimToken, reclaimStat);
  }
}

export function withStateLock(cwd, fn, options = {}) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), STATE_LOCK_FILE_NAME);
  const existingDepth = heldLocks.get(lockPath) ?? 0;
  if (existingDepth > 0) {
    heldLocks.set(lockPath, existingDepth + 1);
    try {
      return fn();
    } finally {
      heldLocks.set(lockPath, existingDepth);
    }
  }

  const deadline = Date.now() + resolveLockTimeoutMs(options);
  const myToken = createLockToken();
  let myStat = null;
  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      myStat = writeLockFileExclusive(lockPath, myToken);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      const observed = inspectLockFile(lockPath);
      if (observed.exists && observed.stale) {
        if (tryReclaimStaleLock(lockPath, observed)) {
          continue;
        }
      }
      sleepSync(15);
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for state lock: ${lockPath}`);
  }

  heldLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockPath);
    releaseLockIfOwned(lockPath, myToken, myStat);
  }
}

function preserveCorruptStateFile(stateFile, reason) {
  const backupPath = `${stateFile}.corrupt-${Date.now()}-${randomBytes(3).toString("hex")}`;
  try {
    fs.renameSync(stateFile, backupPath);
    process.stderr.write(
      `[codex-companion] Warning: corrupted state file preserved at ${backupPath} (${reason}).\n`
    );
  } catch (error) {
    if (error?.code !== "ENOENT") {
      process.stderr.write(
        `[codex-companion] Warning: corrupted state file at ${stateFile} (${reason}).\n`
      );
    }
  }
}

function parseStatePayload(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), state: null };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, reason: "expected a JSON object", state: null };
  }
  if (parsed.config !== undefined && !isPlainObject(parsed.config)) {
    return { ok: false, reason: "expected config object", state: null };
  }
  if (parsed.jobs !== undefined && !Array.isArray(parsed.jobs)) {
    return { ok: false, reason: "expected jobs array", state: null };
  }

  return {
    ok: true,
    reason: null,
    state: {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    }
  };
}

function inspectLegacyEntry(targetPath, expectedType) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, safe: false, reason: "missing" };
    }
    return { exists: true, safe: false, reason: error?.message || "unreadable" };
  }

  if (stat.isSymbolicLink()) {
    return { exists: true, safe: false, reason: "symlink" };
  }
  if (expectedType === "dir" && !stat.isDirectory()) {
    return { exists: true, safe: false, reason: "not-directory" };
  }
  if (expectedType === "file" && !stat.isFile()) {
    return { exists: true, safe: false, reason: "not-regular-file" };
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return { exists: true, safe: false, reason: "wrong-owner" };
    }
    if ((stat.mode & 0o022) !== 0) {
      return { exists: true, safe: false, reason: "group-or-world-writable" };
    }
  }
  return { exists: true, safe: true, reason: null, stat };
}

function copySafeLegacyFile(srcPath, destPath) {
  const check = inspectLegacyEntry(srcPath, "file");
  if (!check.exists || !check.safe) {
    return false;
  }
  try {
    const content = fs.readFileSync(srcPath, "utf8");
    writeFileAtomic(destPath, content);
    return true;
  } catch {
    return false;
  }
}

function maybeMigrateLegacyState(cwd) {
  const { isFallback } = resolveStateRoot();
  if (!isFallback) {
    return null;
  }

  const newStateDir = resolveStateDir(cwd);
  const newStateFile = path.join(newStateDir, STATE_FILE_NAME);
  if (fs.existsSync(newStateFile)) {
    return null;
  }

  const legacyRoot = path.join(os.tmpdir(), LEGACY_STATE_DIR_NAME);
  const workspaceDirName = path.basename(newStateDir);
  const legacyStateDir = path.join(legacyRoot, workspaceDirName);
  const legacyStateFile = path.join(legacyStateDir, STATE_FILE_NAME);

  // Fast exit when no legacy workspace state exists (keeps pure reads directory-creation-free).
  // Always inspect legacyRoot FIRST so an unverified/symlinked parent is never traversed.
  const rootProbe = inspectLegacyEntry(legacyRoot, "dir");
  if (!rootProbe.exists) {
    return null;
  }
  if (rootProbe.safe) {
    const dirProbe = inspectLegacyEntry(legacyStateDir, "dir");
    if (!dirProbe.exists) {
      return null;
    }
    if (dirProbe.safe) {
      const fileProbe = inspectLegacyEntry(legacyStateFile, "file");
      if (!fileProbe.exists) {
        return null;
      }
    }
  }

  return withStateLock(cwd, () => {
    if (fs.existsSync(newStateFile)) {
      return readStateUnlocked(cwd, { allowQuarantine: true, skipMigration: true });
    }

    const rootCheck = inspectLegacyEntry(legacyRoot, "dir");
    if (!rootCheck.exists) {
      return null;
    }
    const dirCheck = rootCheck.safe ? inspectLegacyEntry(legacyStateDir, "dir") : null;
    if (rootCheck.safe && !dirCheck.exists) {
      return null;
    }
    const fileCheck = rootCheck.safe && dirCheck.safe ? inspectLegacyEntry(legacyStateFile, "file") : null;

    if (rootCheck.safe && dirCheck.safe && !fileCheck.exists) {
      // Legacy directory exists without state.json; nothing to migrate.
      return null;
    }

    if (!rootCheck.safe || !dirCheck.safe || !fileCheck.safe) {
      const reason = !rootCheck.safe
        ? `legacy root ${rootCheck.reason}`
        : !dirCheck.safe
          ? `legacy workspace dir ${dirCheck.reason}`
          : `legacy state file ${fileCheck.reason}`;
      process.stderr.write(
        `[codex-companion] Warning: skipped migrating legacy state at ${legacyStateDir} (${reason}). If you previously enabled the stop-time review gate, re-enable it with /codex-setup --enable-review-gate.\n`
      );
      return commitStateUnlocked(cwd, defaultState());
    }

    let raw;
    try {
      raw = fs.readFileSync(legacyStateFile, "utf8");
    } catch {
      process.stderr.write(
        `[codex-companion] Warning: failed to read legacy state at ${legacyStateFile}. If you previously enabled the stop-time review gate, re-enable it with /codex-setup --enable-review-gate.\n`
      );
      return commitStateUnlocked(cwd, defaultState());
    }

    const parsed = parseStatePayload(raw);
    if (!parsed.ok) {
      process.stderr.write(
        `[codex-companion] Warning: skipped migrating invalid legacy state at ${legacyStateFile} (${parsed.reason}). If you previously enabled the stop-time review gate, re-enable it with /codex-setup --enable-review-gate.\n`
      );
      return commitStateUnlocked(cwd, defaultState());
    }

    const legacyJobsDir = path.join(legacyStateDir, JOBS_DIR_NAME);
    const legacyJobsDirCheck = inspectLegacyEntry(legacyJobsDir, "dir");
    const newJobsDir = path.join(newStateDir, JOBS_DIR_NAME);
    const migratedJobs = [];

    for (const rawJob of parsed.state.jobs) {
      const job = sanitizeIndexJob(rawJob);
      if (!isPlainObject(job)) {
        continue;
      }

      let nextLogFile = null;
      if (isValidJobId(job.id) && legacyJobsDirCheck.exists && legacyJobsDirCheck.safe) {
        const legacyLogPath = path.join(legacyJobsDir, `${job.id}.log`);
        const newLogPath = path.join(newJobsDir, `${job.id}.log`);
        if (copySafeLegacyFile(legacyLogPath, newLogPath)) {
          nextLogFile = newLogPath;
        }

        const legacyJobPath = path.join(legacyJobsDir, `${job.id}.json`);
        const jobFileCheck = inspectLegacyEntry(legacyJobPath, "file");
        if (jobFileCheck.exists && jobFileCheck.safe) {
          try {
            const storedJob = JSON.parse(fs.readFileSync(legacyJobPath, "utf8"));
            if (isPlainObject(storedJob)) {
              const updatedStored = {
                ...storedJob,
                ...(nextLogFile ? { logFile: nextLogFile } : storedJob.logFile ? { logFile: null } : {})
              };
              writeJobFileUnlocked(cwd, job.id, updatedStored);
            }
          } catch {
            // Skip unreadable legacy job detail file.
          }
        }
      }

      migratedJobs.push({
        ...job,
        ...(nextLogFile ? { logFile: nextLogFile } : job.logFile ? { logFile: null } : {})
      });
    }

    return commitStateUnlocked(cwd, {
      ...parsed.state,
      jobs: migratedJobs
    });
  });
}

function readStateUnlocked(cwd, { allowQuarantine = true, skipMigration = false } = {}) {
  const chain = validateStateDirectoryChain(cwd);
  if (!chain.exists) {
    if (!skipMigration) {
      const migrated = maybeMigrateLegacyState(cwd);
      if (migrated) {
        return migrated;
      }
    }
    return defaultState();
  }

  const stateFile = resolveStateFile(cwd);
  const fileCheck = validateExistingRegularFile(stateFile);
  if (!fileCheck.exists) {
    if (!skipMigration) {
      const migrated = maybeMigrateLegacyState(cwd);
      if (migrated) {
        return migrated;
      }
    }
    return defaultState();
  }

  let raw;
  try {
    raw = fs.readFileSync(stateFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return defaultState();
    }
    throw error;
  }

  const parsed = parseStatePayload(raw);
  if (parsed.ok) {
    return parsed.state;
  }

  if (allowQuarantine) {
    preserveCorruptStateFile(stateFile, parsed.reason);
    return defaultState();
  }

  return { __corruptState: true, reason: parsed.reason };
}

export function loadState(cwd) {
  const result = readStateUnlocked(cwd, { allowQuarantine: false });
  if (!result?.__corruptState) {
    return result;
  }

  // Re-verify corruption under the state lock before quarantining so we never
  // rename a state file that another writer concurrently repaired.
  try {
    return withStateLock(cwd, () => readStateUnlocked(cwd, { allowQuarantine: true, skipMigration: true }));
  } catch {
    process.stderr.write(
      `[codex-companion] Warning: corrupted state file at ${resolveStateFile(cwd)} (${result.reason}).\n`
    );
    return defaultState();
  }
}

function sanitizeIndexJob(job) {
  if (!isPlainObject(job)) {
    return job;
  }
  const { request: _request, result: _result, rendered: _rendered, ...rest } = job;
  return rest;
}

function sortJobsByUpdatedDesc(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

function pruneJobs(jobs) {
  const active = [];
  const terminal = [];
  for (const job of jobs) {
    if (isActiveJobStatus(job?.status)) {
      active.push(job);
    } else {
      terminal.push(job);
    }
  }

  const sortedActive = sortJobsByUpdatedDesc(active);
  const sortedTerminal = sortJobsByUpdatedDesc(terminal);
  const terminalBudget = Math.max(0, MAX_JOBS - sortedActive.length);
  const keptTerminal = sortedTerminal.slice(0, terminalBudget);
  const pruned = sortedTerminal.slice(terminalBudget);
  const retained = sortJobsByUpdatedDesc([...sortedActive, ...keptTerminal]);
  return { retained, pruned };
}

function isPathInsideDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) {
    return false;
  }
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  return path.dirname(resolvedTarget) === resolvedParent;
}

function removeFileIfExists(filePath) {
  if (!filePath) {
    return;
  }
  try {
    const check = validateExistingRegularFile(filePath);
    if (!check.exists) {
      return;
    }
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // Best-effort post-commit cleanup; refuses symlinks / foreign-owned files.
    }
  }
}

function cleanupPrunedTerminalJobs(cwd, prunedJobs) {
  if (!Array.isArray(prunedJobs) || prunedJobs.length === 0) {
    return;
  }
  const chain = validateStateDirectoryChain(cwd, { includeJobsDir: true });
  if (!chain.exists) {
    return;
  }
  const jobsDir = resolveJobsDir(cwd);
  for (const job of prunedJobs) {
    if (!job || isActiveJobStatus(job.status)) {
      continue;
    }
    if (isValidJobId(job.id)) {
      removeFileIfExists(path.join(jobsDir, `${job.id}.json`));
      removeFileIfExists(path.join(jobsDir, `${job.id}.log`));
    }
    if (typeof job.logFile === "string" && isPathInsideDir(job.logFile, jobsDir)) {
      removeFileIfExists(job.logFile);
    }
  }
}

function commitStateUnlocked(cwd, state) {
  ensureStateDir(cwd);
  const sanitizedJobs = (state.jobs ?? []).map(sanitizeIndexJob);
  const { retained: nextJobs, pruned } = pruneJobs(sanitizedJobs);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  cleanupPrunedTerminalJobs(cwd, pruned);
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => commitStateUnlocked(cwd, state));
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = readStateUnlocked(cwd);
    mutate(state);
    return commitStateUnlocked(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const safePrefix = String(prefix ?? "job").replace(/[^a-zA-Z0-9_-]+/g, "") || "job";
  const random = randomBytes(4).toString("hex");
  return `${safePrefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const cleanPatch = sanitizeIndexJob(jobPatch);
    const existingIndex = state.jobs.findIndex((job) => job.id === cleanPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...cleanPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...cleanPatch,
      updatedAt: timestamp
    };
  });
}

export function transitionJob(cwd, jobId, { allowedFromStatuses = null, patch = {}, mutateStoredJob = null } = {}) {
  assertValidJobId(jobId);
  return withStateLock(cwd, () => {
    const state = readStateUnlocked(cwd);
    const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
    if (existingIndex === -1) {
      return { transitioned: false, reason: "not-found", job: null, storedJob: null };
    }

    const existing = state.jobs[existingIndex];
    if (Array.isArray(allowedFromStatuses) && !allowedFromStatuses.includes(existing.status)) {
      return { transitioned: false, reason: "status-mismatch", job: existing, storedJob: null };
    }

    const timestamp = nowIso();
    const cleanPatch = sanitizeIndexJob(patch);
    const updatedIndexJob = {
      ...existing,
      ...cleanPatch,
      id: jobId,
      updatedAt: timestamp
    };
    state.jobs[existingIndex] = updatedIndexJob;

    let updatedStoredJob = null;
    if (typeof mutateStoredJob === "function") {
      const jobFile = resolveJobFile(cwd, jobId);
      let existingStored = null;
      if (fs.existsSync(jobFile)) {
        try {
          existingStored = readJobFile(jobFile);
        } catch {
          existingStored = null;
        }
      }
      updatedStoredJob = mutateStoredJob(existingStored, updatedIndexJob);
      if (updatedStoredJob && isPlainObject(updatedStoredJob)) {
        writeJobFileUnlocked(cwd, jobId, updatedStoredJob);
      }
    }

    commitStateUnlocked(cwd, state);
    return {
      transitioned: true,
      reason: null,
      job: updatedIndexJob,
      storedJob: updatedStoredJob
    };
  });
}

export function claimQueuedJob(cwd, jobId, { expectedJobClass = null, patch = {} } = {}) {
  assertValidJobId(jobId);
  return withStateLock(cwd, () => {
    const state = readStateUnlocked(cwd);
    const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
    if (existingIndex === -1) {
      return { claimed: false, reason: "not-found", job: null, storedJob: null, request: null };
    }

    const existing = state.jobs[existingIndex];
    if (existing.status !== "queued") {
      return { claimed: false, reason: `status-${existing.status}`, job: existing, storedJob: null, request: null };
    }
    if (expectedJobClass && existing.jobClass !== expectedJobClass) {
      return { claimed: false, reason: "job-class-mismatch", job: existing, storedJob: null, request: null };
    }

    const jobFile = resolveJobFile(cwd, jobId);
    if (!fs.existsSync(jobFile)) {
      return { claimed: false, reason: "missing-job-file", job: existing, storedJob: null, request: null };
    }

    const storedJob = readJobFile(jobFile);
    if (!isPlainObject(storedJob) || storedJob.id !== jobId) {
      return { claimed: false, reason: "invalid-job-file", job: existing, storedJob: null, request: null };
    }
    if (!isPlainObject(storedJob.request)) {
      return { claimed: false, reason: "missing-request", job: existing, storedJob: null, request: null };
    }

    const request = storedJob.request;
    const { request: _droppedRequest, ...storedWithoutRequest } = storedJob;
    const timestamp = nowIso();
    const logFile = resolveJobLogFile(cwd, jobId);
    const runningFields = {
      status: "running",
      phase: "starting",
      startedAt: timestamp,
      pid: process.pid,
      logFile,
      ...sanitizeIndexJob(patch)
    };

    const updatedIndexJob = {
      ...existing,
      ...runningFields,
      id: jobId,
      updatedAt: timestamp
    };
    const updatedStoredJob = {
      ...storedWithoutRequest,
      ...runningFields,
      id: jobId,
      workspaceRoot: resolveWorkspaceRoot(cwd),
      updatedAt: timestamp
    };

    state.jobs[existingIndex] = updatedIndexJob;
    // Commit index transition to "running" BEFORE stripping request from the job file so a
    // failed index commit never leaves a queued job missing its request payload.
    commitStateUnlocked(cwd, state);
    try {
      writeJobFileUnlocked(cwd, jobId, updatedStoredJob);
    } catch (error) {
      state.jobs[existingIndex] = existing;
      try {
        commitStateUnlocked(cwd, state);
      } catch {
        // Best-effort rollback of index state.
      }
      throw error;
    }

    return {
      claimed: true,
      reason: null,
      job: updatedIndexJob,
      storedJob: updatedStoredJob,
      request
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

function writeJobFileUnlocked(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function writeJobFile(cwd, jobId, payload) {
  assertValidJobId(jobId);
  return withStateLock(cwd, () => writeJobFileUnlocked(cwd, jobId, payload));
}

export function readJobFile(jobFile) {
  validateExistingDirectory(path.dirname(jobFile), { tightenPermissions: false });
  const check = validateExistingRegularFile(jobFile);
  if (!check.exists) {
    const error = /** @type {NodeJS.ErrnoException} */ (
      new Error(`ENOENT: no such file or directory, open '${jobFile}'`)
    );
    error.code = "ENOENT";
    throw error;
  }
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

export function resolveJobLogFile(cwd, jobId) {
  assertValidJobId(jobId);
  ensureStateDir(cwd);
  const jobsDir = resolveJobsDir(cwd);
  const resolved = path.join(jobsDir, `${jobId}.log`);
  if (!isPathInsideDir(resolved, jobsDir)) {
    throw new Error(`Invalid job log path for id: ${jobId}`);
  }
  return resolved;
}

export function resolveJobFile(cwd, jobId) {
  assertValidJobId(jobId);
  ensureStateDir(cwd);
  const jobsDir = resolveJobsDir(cwd);
  const resolved = path.join(jobsDir, `${jobId}.json`);
  if (!isPathInsideDir(resolved, jobsDir)) {
    throw new Error(`Invalid job file path for id: ${jobId}`);
  }
  return resolved;
}
