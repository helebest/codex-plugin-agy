import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { isProcessAlive, terminateProcessTree, verifyProcessIdentity } from "./process.mjs";
import { resolveStateDir } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
export const BROKER_TOKEN_ENV = "CODEX_COMPANION_BROKER_TOKEN";

const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = "broker.lock";
const BROKER_TOKEN_FILE = "broker.token";
const BROKER_LOCK_EMPTY_GRACE_MS = 5_000;
const BROKER_LOCK_RETRY_MS = 40;
const CHILD_EXIT_WAIT_MS = 1000;
const MAX_CONFIG_TOML_BYTES = 1024 * 1024;
const PROVIDER_CREDENTIAL_ENV_PATTERN =
  /(?:^|_)(?:API_KEY|PROVIDER_KEY|AUTH_TOKEN|BEARER_TOKEN|ACCESS_TOKEN|SECRET_KEY)$/i;
const CONFIG_ENV_KEY_PATTERN =
  /^\s*(?:env_key|bearer_token_env_var)\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gm;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathForCompare(targetPath) {
  return process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function isStrictlyInsideDir(parentDir, targetPath) {
  if (!parentDir || !targetPath) {
    return false;
  }
  const canonicalParent = normalizePathForCompare(canonicalPath(parentDir));
  const canonicalTarget = normalizePathForCompare(canonicalPath(targetPath));
  const prefix = canonicalParent.endsWith(path.sep) ? canonicalParent : `${canonicalParent}${path.sep}`;
  return canonicalTarget !== canonicalParent && canonicalTarget.startsWith(prefix);
}

function isDirectChildOfDir(parentDir, targetPath) {
  if (!parentDir || !targetPath) {
    return false;
  }
  const baseName = path.basename(targetPath);
  if (!baseName || baseName === "." || baseName === "..") {
    return false;
  }
  const canonicalParent = normalizePathForCompare(canonicalPath(parentDir));
  const canonicalTargetParent = normalizePathForCompare(canonicalPath(path.dirname(targetPath)));
  return canonicalTargetParent === canonicalParent;
}

function isTrustedOwnedRegularFile(filePath, { allowSocket = false } = {}) {
  if (!filePath) {
    return false;
  }
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      return false;
    }
    const validType = stat.isFile() || (allowSocket && stat.isSocket());
    if (!validType) {
      return false;
    }
    if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function validatePrivateDirectory(dirPath, { create = false, throwOnInvalid = true } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (!create) {
        return { exists: false, valid: true };
      }
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      stat = fs.lstatSync(dirPath);
    } else {
      if (throwOnInvalid) {
        throw error;
      }
      return { exists: false, valid: false };
    }
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    if (throwOnInvalid) {
      throw new Error(`Refusing to use non-directory or symlink state path: ${dirPath}`);
    }
    return { exists: true, valid: false };
  }

  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      if (throwOnInvalid) {
        throw new Error(`Refusing to use state directory owned by another user: ${dirPath}`);
      }
      return { exists: true, valid: false };
    }
    if ((stat.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, 0o700);
    }
  }

  return { exists: true, valid: true };
}

function validateStateDirChain(cwd, { create = false, throwOnInvalid = true } = {}) {
  const stateDir = resolveStateDir(cwd);
  const stateRoot = path.dirname(stateDir);

  const rootCheck = validatePrivateDirectory(stateRoot, { create, throwOnInvalid });
  if (!rootCheck.valid) {
    return { exists: true, valid: false, stateDir };
  }
  if (!rootCheck.exists && !create) {
    return { exists: false, valid: true, stateDir };
  }

  const dirCheck = validatePrivateDirectory(stateDir, { create, throwOnInvalid });
  return { exists: dirCheck.exists, valid: dirCheck.valid, stateDir };
}

function isTrustedSessionDir(sessionDir, { cwd = null } = {}) {
  if (!sessionDir || typeof sessionDir !== "string") {
    return false;
  }
  let stat;
  try {
    stat = fs.lstatSync(sessionDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }
  if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    return false;
  }

  const insideTmp = isStrictlyInsideDir(os.tmpdir(), sessionDir);
  const insideState = cwd ? isStrictlyInsideDir(resolveStateDir(cwd), sessionDir) : false;
  return insideTmp || insideState;
}

function readConfigEnvKeyNames(configPath) {
  try {
    const stat = fs.lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CONFIG_TOML_BYTES) {
      return [];
    }
    const content = fs.readFileSync(configPath, "utf8");
    const keys = [];
    CONFIG_ENV_KEY_PATTERN.lastIndex = 0;
    let match = CONFIG_ENV_KEY_PATTERN.exec(content);
    while (match !== null) {
      if (match[1]) {
        keys.push(match[1]);
      }
      match = CONFIG_ENV_KEY_PATTERN.exec(content);
    }
    return keys;
  } catch {
    return [];
  }
}

function getEnvValue(env, key, caseInsensitive = process.platform === "win32") {
  if (!env || typeof env !== "object") {
    return undefined;
  }
  if (!caseInsensitive) {
    return env[key];
  }
  const target = key.toUpperCase();
  for (const [candidateKey, candidateValue] of Object.entries(env)) {
    if (candidateKey.toUpperCase() === target) {
      return candidateValue;
    }
  }
  return undefined;
}

export function computeBrokerEnvFingerprint(env = process.env, cwd = null) {
  const source = env ?? process.env;
  const isWin = process.platform === "win32";
  const entries = new Map();

  const rawCodexHome = getEnvValue(source, "CODEX_HOME", isWin);
  const homeDir =
    getEnvValue(source, "HOME", isWin) ||
    getEnvValue(source, "USERPROFILE", isWin) ||
    os.homedir();
  const effectiveCodexHome = rawCodexHome
    ? path.resolve(String(rawCodexHome))
    : path.join(String(homeDir), ".codex");
  entries.set("EFFECTIVE_CODEX_HOME", isWin ? effectiveCodexHome.toLowerCase() : effectiveCodexHome);

  if (!isWin) {
    const xdgConfigHome = getEnvValue(source, "XDG_CONFIG_HOME", false);
    if (xdgConfigHome) {
      entries.set("XDG_CONFIG_HOME", path.resolve(String(xdgConfigHome)));
    }
  }

  const configEnvKeys = new Set(readConfigEnvKeyNames(path.join(effectiveCodexHome, "config.toml")));
  if (cwd) {
    for (const keyName of readConfigEnvKeyNames(path.join(path.resolve(cwd), ".codex", "config.toml"))) {
      configEnvKeys.add(keyName);
    }
  }
  for (const keyName of configEnvKeys) {
    const val = getEnvValue(source, keyName, isWin);
    if (val !== undefined && val !== "") {
      const normalizedKey = isWin ? keyName.toUpperCase() : keyName;
      entries.set(normalizedKey, String(val));
    }
  }

  for (const [rawKey, rawValue] of Object.entries(source)) {
    if (rawValue === undefined || rawValue === "") {
      continue;
    }
    const upperKey = rawKey.toUpperCase();
    if (
      upperKey.startsWith("CODEX_COMPANION_") ||
      upperKey === "CODEX_PLUGIN_DATA" ||
      upperKey === "CODEX_HOME"
    ) {
      continue;
    }
    if (
      upperKey.startsWith("CODEX_") ||
      upperKey.startsWith("OPENAI_") ||
      upperKey.startsWith("AZURE_OPENAI_") ||
      PROVIDER_CREDENTIAL_ENV_PATTERN.test(upperKey)
    ) {
      const normalizedKey = isWin ? upperKey : rawKey;
      entries.set(normalizedKey, String(rawValue));
    }
  }

  const canonical = [...entries.entries()].sort(([left], [right]) => left.localeCompare(right));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

export function createBrokerSessionDir(prefix = "cxc-") {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(sessionDir, 0o700);
    } catch {
      // Ignore platforms/filesystems that do not support POSIX chmod.
    }
  }
  return sessionDir;
}

function resolveSessionDirFromEndpoint(endpoint) {
  if (!endpoint) {
    return null;
  }
  try {
    const target = parseBrokerEndpoint(endpoint);
    if (target.kind === "unix") {
      return path.dirname(target.path);
    }
    if (target.kind === "pipe") {
      const match = /^\\\\\.\\pipe\\(.+)-codex-app-server$/i.exec(target.path);
      if (match?.[1]) {
        return path.join(os.tmpdir(), match[1]);
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function loadBrokerTokenForEndpoint(endpoint) {
  const sessionDir = resolveSessionDirFromEndpoint(endpoint);
  if (!sessionDir || !isTrustedSessionDir(sessionDir)) {
    return null;
  }
  const tokenFile = path.join(sessionDir, BROKER_TOKEN_FILE);
  try {
    if (!isTrustedOwnedRegularFile(tokenFile)) {
      return null;
    }
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

function writePrivateFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  validatePrivateDirectory(dir, { create: true, throwOnInvalid: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // Ignore chmod failures on unsupported filesystems.
    }
  }
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      if (error?.code !== "EPERM" && error?.code !== "EBUSY") {
        break;
      }
      // Brief synchronous spin fallback for transient Windows rename contention.
      const until = Date.now() + 20;
      while (Date.now() < until) {
        // wait
      }
    }
  }
  try {
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
  } catch {
    // Best-effort temp cleanup.
  }
  throw lastError;
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000, options = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (options.shouldAbort?.()) {
      return false;
    }
    const remaining = Math.max(10, timeoutMs - (Date.now() - start));
    const ready = await new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(attemptTimer);
        resolve(value);
      };
      const socket = connectToEndpoint(endpoint);
      const attemptTimer = setTimeout(() => {
        socket.destroy();
        done(false);
      }, Math.min(remaining, 250));
      attemptTimer.unref?.();
      socket.on("connect", () => {
        socket.end();
        done(true);
      });
      socket.on("error", () => {
        socket.destroy();
        done(false);
      });
    });
    if (ready) {
      return true;
    }
    if (options.shouldAbort?.()) {
      return false;
    }
    await sleep(50);
  }
  return false;
}

export async function sendBrokerShutdown(endpoint, options = {}) {
  const token = options.token ?? loadBrokerTokenForEndpoint(endpoint);
  const timeoutMs = options.timeoutMs ?? 4000;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const socket = connectToEndpoint(endpoint);
    socket.setEncoding("utf8");
    const timer = setTimeout(() => {
      socket.destroy();
      done();
    }, timeoutMs);
    timer.unref?.();
    socket.on("connect", () => {
      const params = token ? { token } : {};
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params })}\n`);
    });
    socket.on("data", () => {
      socket.end();
      done();
    });
    socket.on("error", done);
    socket.on("close", done);
  });
}

export function spawnBrokerProcess({
  scriptPath,
  cwd,
  endpoint,
  pidFile,
  logFile,
  sessionDir = null,
  brokerStateFile = null,
  instanceId = null,
  authToken = null,
  env = process.env
}) {
  const args = [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile];
  if (logFile) {
    args.push("--log-file", logFile);
  }
  if (sessionDir) {
    args.push("--session-dir", sessionDir);
  }
  if (brokerStateFile) {
    args.push("--broker-state-file", brokerStateFile);
  }
  if (instanceId) {
    args.push("--instance-id", instanceId);
  }
  const childEnv = {
    ...env,
    ...(authToken ? { [BROKER_TOKEN_ENV]: authToken } : {})
  };
  const logFd = fs.openSync(logFile, "a", 0o600);
  try {
    const child = spawn(process.execPath, args, {
      cwd,
      env: childEnv,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true
    });
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

function buildCurrentProcessIdentity() {
  return {
    processName: path.basename(process.execPath).replace(/\.exe$/i, ""),
    processStartTimeMs: Math.round(Date.now() - process.uptime() * 1000)
  };
}

function pidFileMatches(pidFile, expectedPid) {
  if (!pidFile || !Number.isFinite(expectedPid)) {
    return false;
  }
  try {
    if (!isTrustedOwnedRegularFile(pidFile)) {
      return false;
    }
    const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isFinite(parsed) && parsed === expectedPid;
  } catch {
    return false;
  }
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

function resolveBrokerLockFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_LOCK_FILE);
}

function tryReadLockMetadata(lockFile) {
  try {
    if (!isTrustedOwnedRegularFile(lockFile)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function evaluateBrokerLockStale(lockFile, options = {}) {
  const emptyGraceMs =
    Number.isFinite(options.emptyGraceMs) && options.emptyGraceMs >= 0
      ? options.emptyGraceMs
      : BROKER_LOCK_EMPTY_GRACE_MS;

  let stat;
  try {
    stat = fs.lstatSync(lockFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { stale: false, missing: true, token: null, pid: null };
    }
    return { stale: false, missing: false, token: null, pid: null };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { stale: false, missing: false, token: null, pid: null };
  }

  const meta = tryReadLockMetadata(lockFile);
  if (!meta) {
    const ageMs = Date.now() - stat.mtimeMs;
    return {
      stale: ageMs >= emptyGraceMs,
      missing: false,
      token: null,
      pid: null
    };
  }

  const ownerPid = Number.isInteger(meta.pid) && meta.pid > 0 ? meta.pid : null;
  const ownerToken = typeof meta.token === "string" && meta.token ? meta.token : null;
  if (ownerPid === null) {
    const ageMs = Date.now() - stat.mtimeMs;
    return {
      stale: ageMs >= emptyGraceMs,
      missing: false,
      token: ownerToken,
      pid: null
    };
  }

  if (!isProcessAlive(ownerPid)) {
    return { stale: true, missing: false, token: ownerToken, pid: ownerPid };
  }

  // Never preempt a live holder by age alone; only treat as stale if PID reuse is proven.
  if (meta.processIdentity && typeof meta.processIdentity === "object") {
    const identityCheck = verifyProcessIdentity(ownerPid, meta.processIdentity);
    if (identityCheck.verified === false) {
      return { stale: true, missing: false, token: ownerToken, pid: ownerPid };
    }
  }

  return { stale: false, missing: false, token: ownerToken, pid: ownerPid };
}

function tryReclaimStaleBrokerLock(lockFile, expectedSnapshot, options = {}) {
  const reclaimFile = `${lockFile}.reclaim`;
  const reclaimToken = randomUUID();
  const emptyGraceMs =
    Number.isFinite(options.emptyGraceMs) && options.emptyGraceMs >= 0
      ? options.emptyGraceMs
      : BROKER_LOCK_EMPTY_GRACE_MS;
  let reclaimFd = null;
  try {
    reclaimFd = fs.openSync(reclaimFile, "wx", 0o600);
    fs.writeFileSync(
      reclaimFd,
      JSON.stringify({ pid: process.pid, token: reclaimToken, createdAt: Date.now() }),
      "utf8"
    );
  } catch (error) {
    if (error?.code === "EEXIST") {
      try {
        const reclaimStat = fs.lstatSync(reclaimFile);
        if (!reclaimStat.isSymbolicLink() && reclaimStat.isFile()) {
          const reclaimMeta = tryReadLockMetadata(reclaimFile);
          const reclaimDead =
            reclaimMeta && Number.isInteger(reclaimMeta.pid) && !isProcessAlive(reclaimMeta.pid);
          const reclaimAbandoned = !reclaimMeta && Date.now() - reclaimStat.mtimeMs >= emptyGraceMs;
          if (reclaimDead || reclaimAbandoned) {
            fs.unlinkSync(reclaimFile);
          }
        }
      } catch {
        // Another contender already cleaned or replaced .reclaim.
      }
    }
    return false;
  } finally {
    if (reclaimFd !== null) {
      try {
        fs.closeSync(reclaimFd);
      } catch {
        // Ignore close error.
      }
    }
  }

  try {
    const current = evaluateBrokerLockStale(lockFile, options);
    if (!current.stale) {
      return false;
    }
    if (expectedSnapshot.token !== current.token || expectedSnapshot.pid !== current.pid) {
      return false;
    }
    const lockStat = fs.lstatSync(lockFile);
    if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
      return false;
    }
    fs.unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  } finally {
    try {
      const currentReclaim = tryReadLockMetadata(reclaimFile);
      if (currentReclaim && currentReclaim.token === reclaimToken) {
        fs.unlinkSync(reclaimFile);
      }
    } catch {
      // Ignore already-removed .reclaim file.
    }
  }
}

export async function acquireBrokerLock(lockFile, timeoutMs = 5000, options = {}) {
  const lockDir = path.dirname(lockFile);
  validatePrivateDirectory(path.dirname(lockDir), { create: true, throwOnInvalid: true });
  validatePrivateDirectory(lockDir, { create: true, throwOnInvalid: true });
  const token = randomUUID();
  const start = Date.now();
  const processIdentity = buildCurrentProcessIdentity();

  while (Date.now() - start < timeoutMs) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now(), processIdentity }),
          "utf8"
        );
      } finally {
        fs.closeSync(fd);
      }
      return token;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }

      const evaluation = evaluateBrokerLockStale(lockFile, options);
      if (evaluation.stale) {
        if (tryReclaimStaleBrokerLock(lockFile, evaluation, options)) {
          continue;
        }
      }

      await sleep(BROKER_LOCK_RETRY_MS);
    }
  }

  return null;
}

export function releaseBrokerLock(lockFile, token) {
  if (!token) {
    return;
  }
  try {
    if (!isTrustedOwnedRegularFile(lockFile)) {
      return;
    }
    const meta = tryReadLockMetadata(lockFile);
    if (meta && meta.token === token) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // Ignore already-removed lock file.
  }
}

function readStoredBrokerSession(cwd) {
  const dirCheck = validateStateDirChain(cwd, { create: false, throwOnInvalid: false });
  if (!dirCheck.valid || !dirCheck.exists) {
    return null;
  }

  const stateFile = path.join(dirCheck.stateDir, BROKER_STATE_FILE);
  if (!isTrustedOwnedRegularFile(stateFile)) {
    return null;
  }

  let session;
  try {
    session = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }

  if (!session || typeof session !== "object" || Array.isArray(session)) {
    return null;
  }

  const hasPidFile = typeof session.pidFile === "string" && session.pidFile.length > 0;
  const hasPid = Number.isFinite(session.pid);
  if (hasPidFile || hasPid) {
    const pidFileMissing = hasPidFile && !fs.existsSync(session.pidFile);
    const processDead = hasPid && !isProcessAlive(session.pid);
    if (pidFileMissing || processDead) {
      teardownBrokerSession({
        endpoint: session.endpoint ?? null,
        pidFile: session.pidFile ?? null,
        logFile: session.logFile ?? null,
        tokenFile: session.tokenFile ?? null,
        sessionDir: session.sessionDir ?? null,
        cwd,
        pid: null
      });
      clearBrokerSession(cwd, {
        instanceId: session.instanceId ?? null,
        endpoint: session.endpoint ?? null
      });
      return null;
    }
  }

  return session;
}

function isSessionEnvCompatible(session, env = process.env, cwd = null) {
  const hasProcessMetadata = Boolean(session?.pidFile || Number.isFinite(session?.pid));
  if (!session?.envFingerprint) {
    // Unknown fingerprint on a process-backed broker falls back to direct mode;
    // synthetic endpoint-only records without pid/pidFile remain compatible for status/test harnesses.
    return !hasProcessMetadata;
  }
  return session.envFingerprint === computeBrokerEnvFingerprint(env, cwd);
}

export function loadBrokerSession(cwd, options = {}) {
  const env = options.env ?? process.env;
  const session = readStoredBrokerSession(cwd);
  if (!session) {
    return null;
  }
  if (!isSessionEnvCompatible(session, env, cwd)) {
    return null;
  }
  return session;
}

export function saveBrokerSession(cwd, session) {
  const { stateDir } = validateStateDirChain(cwd, { create: true, throwOnInvalid: true });
  const stateFile = path.join(stateDir, BROKER_STATE_FILE);
  writePrivateFileAtomic(stateFile, `${JSON.stringify(session, null, 2)}\n`);
}

export function clearBrokerSession(cwd, options = {}) {
  const dirCheck = validateStateDirChain(cwd, { create: false, throwOnInvalid: false });
  if (!dirCheck.valid || !dirCheck.exists) {
    return;
  }
  const stateFile = path.join(dirCheck.stateDir, BROKER_STATE_FILE);
  if (!isTrustedOwnedRegularFile(stateFile)) {
    return;
  }
  if (options.instanceId || options.endpoint) {
    try {
      const stored = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (options.instanceId && stored?.instanceId && stored.instanceId !== options.instanceId) {
        return;
      }
      if (!options.instanceId && options.endpoint && stored?.endpoint && stored.endpoint !== options.endpoint) {
        return;
      }
    } catch {
      // Fall through and remove unreadable state file.
    }
  }
  try {
    fs.unlinkSync(stateFile);
  } catch {
    // Ignore concurrent removal.
  }
}

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, 150);
  } catch {
    return false;
  }
}

function defaultKillProcess(pid) {
  terminateProcessTree(pid);
}

async function terminateSpawnedChildConfirmed(child, childExitPromise, killFn, isChildExited) {
  const pid = child?.pid;
  if (isChildExited() || !Number.isInteger(pid) || pid <= 0) {
    return true;
  }

  try {
    killFn(pid);
  } catch {
    // Best-effort initial termination.
  }

  await Promise.race([childExitPromise, sleep(CHILD_EXIT_WAIT_MS)]);
  if (isChildExited() || !isProcessAlive(pid)) {
    return true;
  }

  // Escalate if the child ignored initial termination (e.g. trapped SIGTERM).
  try {
    if (process.platform === "win32") {
      terminateProcessTree(pid);
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    // Ignore ESRCH / permission errors.
  }

  await Promise.race([childExitPromise, sleep(CHILD_EXIT_WAIT_MS)]);
  return isChildExited() || !isProcessAlive(pid);
}

export async function ensureBrokerSession(cwd, options = {}) {
  const env = options.env ?? process.env;
  const envFingerprint = computeBrokerEnvFingerprint(env, cwd);
  const existing = readStoredBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    // Do not reuse or clobber a healthy broker belonging to a different Codex environment.
    return isSessionEnvCompatible(existing, env, cwd) ? existing : null;
  }

  validateStateDirChain(cwd, { create: true, throwOnInvalid: true });

  const timeoutMs = options.timeoutMs ?? 4000;
  const lockFile = resolveBrokerLockFile(cwd);
  const lockToken = await acquireBrokerLock(lockFile, Math.max(timeoutMs + 2500, 5000));
  if (!lockToken) {
    const fallbackExisting = readStoredBrokerSession(cwd);
    if (fallbackExisting && (await isBrokerEndpointReady(fallbackExisting.endpoint))) {
      return isSessionEnvCompatible(fallbackExisting, env, cwd) ? fallbackExisting : null;
    }
    return null;
  }

  try {
    // Double-check inside the per-workspace lock so concurrent cold starts share one broker.
    const lockedExisting = readStoredBrokerSession(cwd);
    if (lockedExisting && (await isBrokerEndpointReady(lockedExisting.endpoint))) {
      return isSessionEnvCompatible(lockedExisting, env, cwd) ? lockedExisting : null;
    }

    if (lockedExisting) {
      let canKillExisting = false;
      if (options.killProcess) {
        canKillExisting = Number.isFinite(lockedExisting.pid);
      } else if (
        Number.isInteger(lockedExisting.pid) &&
        lockedExisting.pid > 0 &&
        pidFileMatches(lockedExisting.pidFile, lockedExisting.pid) &&
        lockedExisting.processIdentity
      ) {
        const identityCheck = verifyProcessIdentity(lockedExisting.pid, lockedExisting.processIdentity);
        if (identityCheck.verified === true) {
          const cmdlineMatchesInstance =
            !identityCheck.cmdline ||
            !lockedExisting.instanceId ||
            identityCheck.cmdline.includes(lockedExisting.instanceId);
          canKillExisting = cmdlineMatchesInstance;
        }
      }

      teardownBrokerSession({
        endpoint: lockedExisting.endpoint ?? null,
        pidFile: lockedExisting.pidFile ?? null,
        logFile: lockedExisting.logFile ?? null,
        tokenFile: lockedExisting.tokenFile ?? null,
        sessionDir: lockedExisting.sessionDir ?? null,
        cwd,
        pid: canKillExisting ? (lockedExisting.pid ?? null) : null,
        killProcess: canKillExisting ? (options.killProcess ?? defaultKillProcess) : null
      });
      clearBrokerSession(cwd, {
        instanceId: lockedExisting.instanceId ?? null,
        endpoint: lockedExisting.endpoint ?? null
      });
    }

    const sessionDir = createBrokerSessionDir();
    const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
    const endpoint = endpointFactory(sessionDir, options.platform);
    const pidFile = path.join(sessionDir, "broker.pid");
    const logFile = path.join(sessionDir, "broker.log");
    const tokenFile = path.join(sessionDir, BROKER_TOKEN_FILE);
    const instanceId = randomUUID();
    const authToken = randomBytes(24).toString("hex");
    writePrivateFileAtomic(tokenFile, `${authToken}\n`);

    const scriptPath =
      options.scriptPath ??
      fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));
    const processIdentity = {
      script: path.basename(scriptPath),
      subcommand: "serve",
      processName: path.basename(process.execPath).replace(/\.exe$/i, ""),
      processStartTimeMs: Date.now()
    };

    const brokerStateFile = resolveBrokerStateFile(cwd);
    const child = spawnBrokerProcess({
      scriptPath,
      cwd,
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      brokerStateFile,
      instanceId,
      authToken,
      env
    });

    let childExited = false;
    const childExitPromise = new Promise((resolve) => {
      child.once("exit", () => {
        childExited = true;
        resolve();
      });
      child.once("error", () => {
        childExited = true;
        resolve();
      });
    });

    const ready = await waitForBrokerEndpoint(endpoint, timeoutMs, {
      shouldAbort: () => childExited
    });
    if (!ready) {
      const exitedConfirmed = await terminateSpawnedChildConfirmed(
        child,
        childExitPromise,
        options.killProcess ?? defaultKillProcess,
        () => childExited
      );
      if (exitedConfirmed) {
        teardownBrokerSession({
          endpoint,
          pidFile,
          logFile,
          tokenFile,
          sessionDir,
          cwd,
          pid: null
        });
      }
      return null;
    }

    const session = {
      endpoint,
      pidFile,
      logFile,
      tokenFile,
      sessionDir,
      pid: child.pid ?? null,
      instanceId,
      token: authToken,
      envFingerprint,
      processIdentity
    };
    const saveFn = options.saveBrokerSession ?? saveBrokerSession;
    try {
      saveFn(cwd, session);
    } catch (error) {
      await sendBrokerShutdown(endpoint, { token: authToken, timeoutMs: 1000 }).catch(() => {});
      const exitedConfirmed = await terminateSpawnedChildConfirmed(
        child,
        childExitPromise,
        options.killProcess ?? defaultKillProcess,
        () => childExited
      );
      if (exitedConfirmed) {
        teardownBrokerSession({
          endpoint,
          pidFile,
          logFile,
          tokenFile,
          sessionDir,
          cwd,
          pid: null
        });
      }
      throw error;
    }
    return session;
  } finally {
    releaseBrokerLock(lockFile, lockToken);
  }
}

function unlinkTrustedFileInDir(sessionDir, filePath, { allowSocket = false } = {}) {
  if (!sessionDir || !filePath) {
    return;
  }
  if (!isDirectChildOfDir(sessionDir, filePath)) {
    return;
  }
  if (!isTrustedOwnedRegularFile(filePath, { allowSocket })) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore already-removed or platform-locked files during teardown.
  }
}

export function teardownBrokerSession({
  endpoint = null,
  pidFile,
  logFile,
  tokenFile = null,
  sessionDir = null,
  cwd = null,
  pid = null,
  killProcess = defaultKillProcess
}) {
  if (Number.isFinite(pid) && killProcess) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  const resolvedSessionDir =
    sessionDir ??
    (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null) ??
    resolveSessionDirFromEndpoint(endpoint);

  if (!isTrustedSessionDir(resolvedSessionDir, { cwd })) {
    return;
  }

  // Always clean canonical filenames derived from the trusted sessionDir, plus any
  // explicitly supplied paths only if they are direct children of that same sessionDir.
  const candidates = new Set([
    path.join(resolvedSessionDir, "broker.pid"),
    path.join(resolvedSessionDir, "broker.log"),
    path.join(resolvedSessionDir, BROKER_TOKEN_FILE)
  ]);
  if (pidFile) {
    candidates.add(pidFile);
  }
  if (logFile) {
    candidates.add(logFile);
  }
  if (tokenFile) {
    candidates.add(tokenFile);
  }

  for (const candidate of candidates) {
    unlinkTrustedFileInDir(resolvedSessionDir, candidate);
  }

  unlinkTrustedFileInDir(resolvedSessionDir, path.join(resolvedSessionDir, "broker.sock"), { allowSocket: true });
  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix") {
        unlinkTrustedFileInDir(resolvedSessionDir, target.path, { allowSocket: true });
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  try {
    fs.rmdirSync(resolvedSessionDir);
  } catch {
    // Ignore non-empty or missing directories.
  }
}
