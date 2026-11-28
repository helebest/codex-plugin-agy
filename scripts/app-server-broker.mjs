#!/usr/bin/env node

import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { BROKER_TOKEN_ENV } from "./lib/broker-lifecycle.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
const ALLOWED_FORWARDED_METHODS = new Set([
  "account/read",
  "config/read",
  "thread/start",
  "thread/resume",
  "thread/name/set",
  "thread/list",
  "thread/read",
  "thread/compact/start",
  "review/start",
  "turn/start",
  "turn/interrupt"
]);

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const IDLE_TIMEOUT_ENV = "CODEX_COMPANION_BROKER_IDLE_MS";
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_BYTES_ENV = "CODEX_COMPANION_BROKER_MAX_FRAME_BYTES";
const DEFAULT_MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const MAX_QUEUE_BYTES_ENV = "CODEX_COMPANION_BROKER_MAX_QUEUE_BYTES";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_ENV = "CODEX_COMPANION_BROKER_HANDSHAKE_TIMEOUT_MS";
const ALLOW_UNAUTHENTICATED_ENV = "CODEX_COMPANION_BROKER_ALLOW_UNAUTHENTICATED";
const BROKER_UNAUTHORIZED_RPC_CODE = -32003;
const MAX_ORPHANED_TRACKING = 500;
const MAX_PENDING_STARTED_THREADS = 200;
const MAX_BUFFERED_REQUEST_NOTIFICATIONS = 256;

function resolvePositiveIntEnv(env, key, fallback) {
  const raw = env?.[key];
  if (raw == null || raw === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.floor(parsed);
  }
  return fallback;
}

function tokensEqual(expected, candidate) {
  if (typeof expected !== "string" || typeof candidate !== "string") {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const candidateBuf = Buffer.from(candidate, "utf8");
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, candidateBuf);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (typeof params?.threadId === "string" && params.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && typeof result?.reviewThreadId === "string" && result.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function extractMessageThreadId(message) {
  if (typeof message?.params?.threadId === "string" && message.params.threadId) {
    return message.params.threadId;
  }
  if (typeof message?.params?.thread?.id === "string" && message.params.thread.id) {
    return message.params.thread.id;
  }
  return null;
}

function extractMessageTurnId(message) {
  if (typeof message?.params?.turnId === "string" && message.params.turnId) {
    return message.params.turnId;
  }
  if (typeof message?.params?.turn?.id === "string" && message.params.turn.id) {
    return message.params.turn.id;
  }
  return null;
}

function extractCollabReceiverThreadIds(message) {
  if (message?.method !== "item/started" && message?.method !== "item/completed") {
    return [];
  }
  const item = message?.params?.item;
  if (item?.type !== "collabAgentToolCall" || !Array.isArray(item.receiverThreadIds)) {
    return [];
  }
  return item.receiverThreadIds.filter((value) => typeof value === "string" && value.length > 0);
}

function addBounded(set, value) {
  if (!value) {
    return;
  }
  if (set.size >= MAX_ORPHANED_TRACKING && !set.has(value)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

function setBoundedMap(map, key, value, maxSize) {
  if (!key) {
    return;
  }
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (!socket || socket.destroyed) {
    return;
  }
  try {
    socket.write(`${JSON.stringify(message)}\n`);
  } catch {
    // Ignore write errors on closing sockets.
  }
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error(
      "Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--log-file <path>] [--session-dir <path>] [--broker-state-file <path>] [--instance-id <id>]"
    );
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint", "log-file", "session-dir", "broker-state-file", "instance-id"],
    booleanOptions: ["allow-unauthenticated"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const logFile = options["log-file"] ? path.resolve(options["log-file"]) : null;
  const sessionDir = options["session-dir"]
    ? path.resolve(options["session-dir"])
    : pidFile
      ? path.dirname(pidFile)
      : logFile
        ? path.dirname(logFile)
        : null;
  const brokerStateFile = options["broker-state-file"] ? path.resolve(options["broker-state-file"]) : null;
  const instanceId = typeof options["instance-id"] === "string" && options["instance-id"].trim()
    ? options["instance-id"].trim()
    : null;
  const allowUnauthenticated =
    Boolean(options["allow-unauthenticated"]) ||
    ["1", "true"].includes(String(process.env[ALLOW_UNAUTHENTICATED_ENV] ?? "").trim().toLowerCase());
  let authToken =
    typeof process.env[BROKER_TOKEN_ENV] === "string" && process.env[BROKER_TOKEN_ENV].trim()
      ? process.env[BROKER_TOKEN_ENV].trim()
      : null;
  if (!authToken && !allowUnauthenticated) {
    authToken = randomBytes(24).toString("hex");
    if (sessionDir) {
      try {
        fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        const tokenPath = path.join(sessionDir, "broker.token");
        fs.writeFileSync(tokenPath, `${authToken}\n`, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(tokenPath, 0o600);
          } catch {
            // Ignore chmod errors on unsupported filesystems.
          }
        }
      } catch {
        // Keep generated authToken in memory even if writing broker.token fails.
      }
    }
  }
  const idleTimeoutMs = resolvePositiveIntEnv(process.env, IDLE_TIMEOUT_ENV, DEFAULT_IDLE_TIMEOUT_MS);
  const maxFrameBytes = resolvePositiveIntEnv(process.env, MAX_FRAME_BYTES_ENV, DEFAULT_MAX_FRAME_BYTES);
  const maxQueueBytes = resolvePositiveIntEnv(process.env, MAX_QUEUE_BYTES_ENV, DEFAULT_MAX_QUEUE_BYTES);
  const queueHighWaterBytes = Math.max(1, Math.floor(maxQueueBytes / 2));
  const handshakeTimeoutMs = resolvePositiveIntEnv(
    process.env,
    HANDSHAKE_TIMEOUT_ENV,
    DEFAULT_HANDSHAKE_TIMEOUT_MS
  );

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });

  /** @type {Set<any>} */
  const socketStates = new Set();
  let nextSocketId = 1;
  /** @type {{ state: any, method: string, params: any, seenThreadIds: Set<string>, completedTurnIds: Set<string>, bufferedNotifications: any[] } | null} */
  let activeRequest = null;
  /** @type {{ state: any, rootThreadIds: Set<string>, threadIds: Set<string>, turnId: string | null } | null} */
  let activeStream = null;
  const orphanedThreadIds = new Set();
  const orphanedTurnIds = new Set();
  /** @type {Map<string, any>} */
  const pendingStartedThreads = new Map();
  let idleTimer = null;
  let shuttingDown = false;
  let shutdownPromise = null;

  function isSocketLive(state) {
    return Boolean(state && !state.closed && !state.socket.destroyed && socketStates.has(state));
  }

  function isIdle() {
    return socketStates.size === 0 && !activeRequest && !activeStream;
  }

  function cancelIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearHandshakeTimer(state) {
    if (state?.handshakeTimer) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    }
  }

  function scheduleIdleTimerIfIdle() {
    cancelIdleTimer();
    if (shuttingDown || !isIdle()) {
      return;
    }
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (shuttingDown || !isIdle()) {
        return;
      }
      await shutdown(server);
      process.exit(0);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function isThreadCurrentlyOwned(threadId) {
    if (!threadId) {
      return false;
    }
    if (activeStream && isSocketLive(activeStream.state) && activeStream.threadIds.has(threadId)) {
      return true;
    }
    if (activeRequest && isSocketLive(activeRequest.state)) {
      const requestThreadId =
        typeof activeRequest.params?.threadId === "string" ? activeRequest.params.threadId : null;
      if (requestThreadId === threadId || activeRequest.seenThreadIds.has(threadId)) {
        return true;
      }
    }
    return false;
  }

  function markOrphaned(threadIds, turnId = null) {
    if (threadIds) {
      for (const threadId of threadIds) {
        if (!isThreadCurrentlyOwned(threadId)) {
          addBounded(orphanedThreadIds, threadId);
          pendingStartedThreads.delete(threadId);
        }
      }
    }
    if (turnId) {
      addBounded(orphanedTurnIds, turnId);
    }
  }

  function flushPendingThreadStarted(socket, threadId) {
    if (!threadId) {
      return;
    }
    const buffered = pendingStartedThreads.get(threadId);
    if (!buffered) {
      return;
    }
    pendingStartedThreads.delete(threadId);
    send(socket, buffered);
  }

  function isTurnMismatchForStream(stream, msgThreadId, msgTurnId) {
    return Boolean(
      stream &&
        msgThreadId &&
        stream.rootThreadIds.has(msgThreadId) &&
        stream.turnId &&
        msgTurnId &&
        msgTurnId !== stream.turnId
    );
  }

  function clearSocketOwnership(state) {
    if (activeRequest?.state === state) {
      const req = activeRequest;
      activeRequest = null;
      if (STREAMING_METHODS.has(req.method)) {
        const orphanIds = new Set(req.seenThreadIds);
        if (typeof req.params?.threadId === "string" && req.params.threadId) {
          orphanIds.add(req.params.threadId);
        }
        markOrphaned(orphanIds, null);
      }
    }
    if (activeStream?.state === state) {
      const stream = activeStream;
      activeStream = null;
      markOrphaned(stream.threadIds, stream.turnId);
    }
  }

  function closeBadSocket(state) {
    if (!state) {
      return;
    }
    state.closed = true;
    state.queue.length = 0;
    state.queuedBytes = 0;
    state.buffer = "";
    state.paused = false;
    clearHandshakeTimer(state);
    socketStates.delete(state);
    clearSocketOwnership(state);
    if (!state.socket.destroyed) {
      state.socket.end();
      setTimeout(() => {
        if (!state.socket.destroyed) {
          state.socket.destroy();
        }
      }, 50).unref?.();
    }
    scheduleIdleTimerIfIdle();
  }

  function routeNotification(message) {
    if (shuttingDown) {
      return;
    }

    const msgThreadId = extractMessageThreadId(message);
    const msgTurnId = extractMessageTurnId(message);
    const receiverThreadIds = extractCollabReceiverThreadIds(message);

    // Drop any notifications emitted by a previously disconnected client's abandoned turn.
    const isOrphanedTurn = Boolean(msgTurnId && orphanedTurnIds.has(msgTurnId));
    const isOrphanedThread = Boolean(msgThreadId && orphanedThreadIds.has(msgThreadId));
    if (isOrphanedTurn || isOrphanedThread) {
      for (const receiverId of receiverThreadIds) {
        addBounded(orphanedThreadIds, receiverId);
        pendingStartedThreads.delete(receiverId);
      }
      if (message.method === "thread/started" && msgThreadId) {
        pendingStartedThreads.delete(msgThreadId);
      }
      if (message.method === "turn/completed") {
        if (msgTurnId) {
          orphanedTurnIds.delete(msgTurnId);
        }
        if (msgThreadId && isOrphanedThread) {
          orphanedThreadIds.delete(msgThreadId);
        }
      }
      return;
    }

    // Never blindly attach unattributed thread/started notifications to the current client;
    // buffer until attributed by thread/start, review/start, or an owned collabAgentToolCall.
    if (message.method === "thread/started") {
      if (!msgThreadId) {
        return;
      }
      if (activeRequest && isSocketLive(activeRequest.state)) {
        const sameStreamOwner = Boolean(activeStream && activeStream.state === activeRequest.state);
        const requestThreadId =
          typeof activeRequest.params?.threadId === "string" ? activeRequest.params.threadId : null;
        if (
          requestThreadId === msgThreadId ||
          activeRequest.seenThreadIds.has(msgThreadId) ||
          (sameStreamOwner && activeStream.threadIds.has(msgThreadId))
        ) {
          send(activeRequest.state.socket, message);
          return;
        }
      }
      if (activeStream && isSocketLive(activeStream.state) && activeStream.threadIds.has(msgThreadId)) {
        send(activeStream.state.socket, message);
        return;
      }
      setBoundedMap(pendingStartedThreads, msgThreadId, message, MAX_PENDING_STARTED_THREADS);
      return;
    }

    if (activeRequest && isSocketLive(activeRequest.state)) {
      const sameStreamOwner = Boolean(activeStream && activeStream.state === activeRequest.state);
      const requestThreadId =
        typeof activeRequest.params?.threadId === "string" ? activeRequest.params.threadId : null;

      if (sameStreamOwner && isTurnMismatchForStream(activeStream, msgThreadId, msgTurnId)) {
        return;
      }

      // Buffer notifications arriving synchronously while a streaming start RPC
      // (turn/start, review/start, thread/compact/start) is awaiting its microtask
      // continuation so the client always receives the RPC response BEFORE stream
      // notifications and only notifications matching resolved rootThreadIds are forwarded.
      if (STREAMING_METHODS.has(activeRequest.method)) {
        if (activeRequest.bufferedNotifications.length < MAX_BUFFERED_REQUEST_NOTIFICATIONS) {
          activeRequest.bufferedNotifications.push(message);
        }
        return;
      }

      const belongsToRequest =
        !msgThreadId ||
        requestThreadId === msgThreadId ||
        activeRequest.seenThreadIds.has(msgThreadId) ||
        (sameStreamOwner && activeStream.threadIds.has(msgThreadId));

      if (!belongsToRequest) {
        return;
      }

      for (const receiverId of receiverThreadIds) {
        activeRequest.seenThreadIds.add(receiverId);
        if (sameStreamOwner) {
          activeStream.threadIds.add(receiverId);
        }
        flushPendingThreadStarted(activeRequest.state.socket, receiverId);
      }

      if (message.method === "turn/completed" && msgTurnId) {
        activeRequest.completedTurnIds.add(msgTurnId);
      }

      send(activeRequest.state.socket, message);

      if (
        sameStreamOwner &&
        message.method === "turn/completed" &&
        (!msgThreadId || activeStream.rootThreadIds.has(msgThreadId)) &&
        (!activeStream.turnId || !msgTurnId || msgTurnId === activeStream.turnId)
      ) {
        activeStream = null;
        scheduleIdleTimerIfIdle();
      }
      return;
    }

    if (activeStream && isSocketLive(activeStream.state)) {
      if (msgThreadId && !activeStream.threadIds.has(msgThreadId)) {
        return;
      }
      if (isTurnMismatchForStream(activeStream, msgThreadId, msgTurnId)) {
        return;
      }

      for (const receiverId of receiverThreadIds) {
        activeStream.threadIds.add(receiverId);
        flushPendingThreadStarted(activeStream.state.socket, receiverId);
      }

      send(activeStream.state.socket, message);

      if (
        message.method === "turn/completed" &&
        (!msgThreadId || activeStream.rootThreadIds.has(msgThreadId)) &&
        (!activeStream.turnId || !msgTurnId || msgTurnId === activeStream.turnId)
      ) {
        activeStream = null;
        scheduleIdleTimerIfIdle();
      }
    }
  }

  function unlinkIfExists(targetPath) {
    if (!targetPath) {
      return;
    }
    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
    } catch {
      // Ignore already-removed or platform-locked files during shutdown.
    }
  }

  async function shutdown(server, { destroySockets = false } = {}) {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shuttingDown = true;
    shutdownPromise = (async () => {
      cancelIdleTimer();
      activeRequest = null;
      activeStream = null;
      for (const state of [...socketStates]) {
        state.closed = true;
        state.queue.length = 0;
        clearHandshakeTimer(state);
        if (!state.socket.destroyed) {
          if (destroySockets) {
            state.socket.destroy();
          } else {
            state.socket.end();
          }
        }
      }
      socketStates.clear();

      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      await appClient.close().catch(() => {});

      if (listenTarget.kind === "unix") {
        unlinkIfExists(listenTarget.path);
      }
      unlinkIfExists(pidFile);
      unlinkIfExists(logFile);
      if (sessionDir) {
        unlinkIfExists(path.join(sessionDir, "broker.token"));
      }
      if (brokerStateFile && fs.existsSync(brokerStateFile)) {
        try {
          const stored = JSON.parse(fs.readFileSync(brokerStateFile, "utf8"));
          const ownsStateFile = instanceId
            ? stored?.instanceId === instanceId || (!stored?.instanceId && stored?.endpoint === endpoint)
            : stored?.endpoint === endpoint;
          if (ownsStateFile) {
            fs.unlinkSync(brokerStateFile);
          }
        } catch {
          // Ignore unreadable or concurrent broker state cleanup.
        }
      }
      if (sessionDir && fs.existsSync(sessionDir)) {
        try {
          fs.rmdirSync(sessionDir);
        } catch {
          // Ignore non-empty or still-open directories during shutdown.
        }
      }
    })();
    return shutdownPromise;
  }

  appClient.setNotificationHandler(routeNotification);

  async function processMessage(state, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      send(state.socket, {
        id: null,
        error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
      });
      closeBadSocket(state);
      return;
    }

    if (!isPlainObject(message)) {
      send(state.socket, {
        id: null,
        error: buildJsonRpcError(-32600, "Invalid JSON-RPC message: expected a JSON object.")
      });
      closeBadSocket(state);
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id") && message.id !== undefined;
    const responseId = hasId ? message.id : null;
    if (typeof message.method !== "string" || !message.method.trim()) {
      send(state.socket, {
        id: responseId,
        error: buildJsonRpcError(-32600, "Invalid JSON-RPC message: missing string method.")
      });
      closeBadSocket(state);
      return;
    }

    if (message.params !== undefined && message.params !== null && !isPlainObject(message.params)) {
      send(state.socket, {
        id: responseId,
        error: buildJsonRpcError(-32602, "Invalid JSON-RPC params: expected an object.")
      });
      closeBadSocket(state);
      return;
    }

    const params = message.params ?? {};

    if (hasId && message.method === "broker/auth") {
      const authorized = (allowUnauthenticated && !authToken) || (Boolean(authToken) && tokensEqual(authToken, params.token));
      if (authorized) {
        state.authenticated = true;
        clearHandshakeTimer(state);
        send(state.socket, {
          id: message.id,
          result: { authenticated: true }
        });
        return;
      }
      send(state.socket, {
        id: message.id,
        error: buildJsonRpcError(BROKER_UNAUTHORIZED_RPC_CODE, "Invalid broker authentication token.")
      });
      closeBadSocket(state);
      return;
    }

    if (hasId && message.method === "broker/shutdown") {
      const authorized = state.authenticated || (Boolean(authToken) && tokensEqual(authToken, params.token));
      if (!authorized) {
        send(state.socket, {
          id: message.id,
          error: buildJsonRpcError(BROKER_UNAUTHORIZED_RPC_CODE, "Unauthorized broker shutdown request.")
        });
        closeBadSocket(state);
        return;
      }
      clearHandshakeTimer(state);
      send(state.socket, { id: message.id, result: {} });
      await shutdown(server);
      process.exit(0);
    }

    if (!state.authenticated) {
      send(state.socket, {
        id: responseId,
        error: buildJsonRpcError(BROKER_UNAUTHORIZED_RPC_CODE, "Broker authentication required.")
      });
      closeBadSocket(state);
      return;
    }

    if (hasId && message.method === "initialize") {
      clearHandshakeTimer(state);
      if (shuttingDown || appClient.closed || appClient.exitResolved) {
        send(state.socket, {
          id: message.id,
          error: buildJsonRpcError(-32000, "Upstream Codex app-server is not available.")
        });
        closeBadSocket(state);
        return;
      }
      send(state.socket, {
        id: message.id,
        result: {
          userAgent: "codex-companion-broker"
        }
      });
      return;
    }

    if (message.method === "initialized" && !hasId) {
      return;
    }

    if (!hasId) {
      return;
    }

    if (!ALLOWED_FORWARDED_METHODS.has(message.method)) {
      send(state.socket, {
        id: message.id,
        error: buildJsonRpcError(-32601, `Method not allowed by Codex broker: ${message.method}`)
      });
      return;
    }

    if (shuttingDown || appClient.closed || appClient.exitResolved) {
      send(state.socket, {
        id: message.id,
        error: buildJsonRpcError(-32000, "Upstream Codex app-server is not available.")
      });
      closeBadSocket(state);
      return;
    }

    const allowInterruptDuringActiveStream =
      isInterruptRequest(message) && activeStream && activeStream.state !== state && !activeRequest;

    if (
      ((activeRequest && activeRequest.state !== state) || (activeStream && activeStream.state !== state)) &&
      !allowInterruptDuringActiveStream
    ) {
      send(state.socket, {
        id: message.id,
        error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
      });
      return;
    }

    if (allowInterruptDuringActiveStream) {
      try {
        const result = await appClient.request(message.method, params);
        if (isSocketLive(state)) {
          send(state.socket, { id: message.id, result });
        }
      } catch (error) {
        if (isSocketLive(state)) {
          send(state.socket, {
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
          });
        }
      }
      return;
    }

    const isStreaming = STREAMING_METHODS.has(message.method);
    if (isStreaming && typeof params?.threadId === "string" && params.threadId) {
      // Allow a new client to resume a persistent thread while old orphaned turnIds remain blocked.
      orphanedThreadIds.delete(params.threadId);
    }
    const requestEntry = {
      state,
      method: message.method,
      params,
      seenThreadIds: new Set(),
      completedTurnIds: new Set(),
      bufferedNotifications: []
    };
    activeRequest = requestEntry;

    try {
      const result = await appClient.request(message.method, params);
      if (activeRequest === requestEntry) {
        activeRequest = null;
      }

      const rootThreadIds = isStreaming ? buildStreamThreadIds(message.method, params, result) : null;
      const turnId = isStreaming && typeof result?.turn?.id === "string" ? result.turn.id : null;
      const matchedBuffered = [];
      if (isStreaming && requestEntry.bufferedNotifications.length > 0) {
        const ownedThreadIds = new Set([...(rootThreadIds ?? []), ...requestEntry.seenThreadIds]);
        for (const bufferedMsg of requestEntry.bufferedNotifications) {
          const bThreadId = extractMessageThreadId(bufferedMsg);
          const bTurnId = extractMessageTurnId(bufferedMsg);
          if (bTurnId && orphanedTurnIds.has(bTurnId)) {
            continue;
          }
          if (bThreadId && orphanedThreadIds.has(bThreadId) && !rootThreadIds?.has(bThreadId)) {
            continue;
          }
          if (bThreadId && !ownedThreadIds.has(bThreadId)) {
            continue;
          }
          if (
            bThreadId &&
            rootThreadIds?.has(bThreadId) &&
            turnId &&
            bTurnId &&
            bTurnId !== turnId
          ) {
            continue;
          }
          for (const receiverId of extractCollabReceiverThreadIds(bufferedMsg)) {
            ownedThreadIds.add(receiverId);
            requestEntry.seenThreadIds.add(receiverId);
          }
          if (bufferedMsg.method === "turn/completed" && bTurnId) {
            requestEntry.completedTurnIds.add(bTurnId);
          }
          matchedBuffered.push(bufferedMsg);
        }
        requestEntry.bufferedNotifications.length = 0;
      }

      const alreadyFinished =
        isStreaming &&
        ((typeof result?.turn?.status === "string" && result.turn.status !== "inProgress") ||
          Boolean(turnId && requestEntry.completedTurnIds.has(turnId)));

      if (!isSocketLive(state)) {
        if (message.method === "thread/start" && typeof result?.thread?.id === "string") {
          pendingStartedThreads.delete(result.thread.id);
        }
        if (isStreaming && !alreadyFinished) {
          const orphanIds = new Set([...(rootThreadIds ?? []), ...requestEntry.seenThreadIds]);
          markOrphaned(orphanIds, turnId);
        }
        scheduleIdleTimerIfIdle();
        return;
      }

      send(state.socket, { id: message.id, result });
      if (message.method === "thread/start" && typeof result?.thread?.id === "string") {
        flushPendingThreadStarted(state.socket, result.thread.id);
      }
      if (isStreaming) {
        for (const tid of rootThreadIds ?? []) {
          orphanedThreadIds.delete(tid);
          flushPendingThreadStarted(state.socket, tid);
        }
        for (const bufferedMsg of matchedBuffered) {
          for (const receiverId of extractCollabReceiverThreadIds(bufferedMsg)) {
            flushPendingThreadStarted(state.socket, receiverId);
          }
          send(state.socket, bufferedMsg);
        }
      }
      if (isStreaming && !alreadyFinished) {
        activeStream = {
          state,
          rootThreadIds: rootThreadIds ?? new Set(),
          threadIds: new Set([...(rootThreadIds ?? []), ...requestEntry.seenThreadIds]),
          turnId
        };
      }
    } catch (error) {
      if (activeRequest === requestEntry) {
        activeRequest = null;
      }
      if (isSocketLive(state)) {
        send(state.socket, {
          id: message.id,
          error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
        });
      }
      scheduleIdleTimerIfIdle();
    }
  }

  async function drainSocketQueue(state) {
    if (state.processing) {
      return;
    }
    state.processing = true;
    try {
      while (state.queue.length > 0 && isSocketLive(state) && !shuttingDown) {
        const entry = state.queue.shift();
        if (!entry) {
          continue;
        }
        state.queuedBytes = Math.max(0, state.queuedBytes - entry.bytes);
        if (state.paused && state.queuedBytes < queueHighWaterBytes && isSocketLive(state)) {
          state.paused = false;
          state.socket.resume();
        }
        if (!entry.line || !entry.line.trim()) {
          continue;
        }
        await processMessage(state, entry.line);
      }
    } catch (error) {
      if (isSocketLive(state)) {
        send(state.socket, {
          id: null,
          error: buildJsonRpcError(-32603, error instanceof Error ? error.message : String(error))
        });
      }
      closeBadSocket(state);
    } finally {
      state.processing = false;
      if (state.paused && state.queuedBytes < queueHighWaterBytes && isSocketLive(state)) {
        state.paused = false;
        state.socket.resume();
      }
    }
  }

  const server = net.createServer((socket) => {
    if (shuttingDown || appClient.closed || appClient.exitResolved) {
      socket.destroy();
      return;
    }

    const state = {
      id: nextSocketId++,
      socket,
      closed: false,
      authenticated: allowUnauthenticated && !authToken,
      buffer: "",
      queue: [],
      queuedBytes: 0,
      paused: false,
      processing: false,
      handshakeTimer: null
    };
    socketStates.add(state);
    cancelIdleTimer();
    socket.setEncoding("utf8");

    state.handshakeTimer = setTimeout(() => {
      state.handshakeTimer = null;
      if (!isSocketLive(state)) {
        return;
      }
      send(state.socket, {
        id: null,
        error: buildJsonRpcError(-32000, "Broker handshake timed out.")
      });
      closeBadSocket(state);
    }, handshakeTimeoutMs);
    state.handshakeTimer.unref?.();

    socket.on("data", (chunk) => {
      if (state.closed || shuttingDown) {
        return;
      }
      cancelIdleTimer();
      state.buffer += chunk;

      let newlineIndex = state.buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = state.buffer.slice(0, newlineIndex);
        state.buffer = state.buffer.slice(newlineIndex + 1);
        const lineBytes = Buffer.byteLength(line, "utf8");
        if (lineBytes > maxFrameBytes) {
          send(state.socket, {
            id: null,
            error: buildJsonRpcError(-32600, `Broker message exceeds maximum frame size (${maxFrameBytes} bytes).`)
          });
          closeBadSocket(state);
          return;
        }
        if (state.queuedBytes + lineBytes > maxQueueBytes) {
          send(state.socket, {
            id: null,
            error: buildJsonRpcError(-32600, `Broker input queue exceeds maximum size (${maxQueueBytes} bytes).`)
          });
          closeBadSocket(state);
          return;
        }
        state.queue.push({ line, bytes: lineBytes });
        state.queuedBytes += lineBytes;
        newlineIndex = state.buffer.indexOf("\n");
      }

      const bufferBytes = Buffer.byteLength(state.buffer, "utf8");
      if (bufferBytes > maxFrameBytes) {
        send(state.socket, {
          id: null,
          error: buildJsonRpcError(-32600, `Broker message exceeds maximum frame size (${maxFrameBytes} bytes).`)
        });
        closeBadSocket(state);
        return;
      }
      if (state.queuedBytes + bufferBytes > maxQueueBytes) {
        send(state.socket, {
          id: null,
          error: buildJsonRpcError(-32600, `Broker input queue exceeds maximum size (${maxQueueBytes} bytes).`)
        });
        closeBadSocket(state);
        return;
      }

      if (!state.paused && state.queuedBytes >= queueHighWaterBytes) {
        state.paused = true;
        state.socket.pause();
      }

      void drainSocketQueue(state);
    });

    const handleDisconnect = () => {
      state.closed = true;
      state.queue.length = 0;
      state.queuedBytes = 0;
      state.buffer = "";
      state.paused = false;
      clearHandshakeTimer(state);
      socketStates.delete(state);
      clearSocketOwnership(state);
      scheduleIdleTimerIfIdle();
    };

    socket.on("close", handleDisconnect);
    socket.on("error", handleDisconnect);
  });

  appClient.onExit((error) => {
    if (shuttingDown) {
      return;
    }
    const detail = error instanceof Error ? error.message : String(error ?? "upstream exited");
    process.stderr.write(`Upstream codex app-server exited: ${detail}\n`);
    void shutdown(server, { destroySockets: true }).finally(() => {
      process.exit(1);
    });
  });

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path, () => {
    if (listenTarget.kind === "unix" && process.platform !== "win32") {
      try {
        fs.chmodSync(listenTarget.path, 0o600);
      } catch {
        // Ignore platforms/filesystems that do not support chmod on sockets.
      }
    }
    writePidFile(pidFile);
    scheduleIdleTimerIfIdle();
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
