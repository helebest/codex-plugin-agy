/**
 * @typedef {Error & { data?: unknown, rpcCode?: number, code?: string }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import {
  clearBrokerSession,
  ensureBrokerSession,
  loadBrokerSession,
  loadBrokerTokenForEndpoint,
  teardownBrokerSession
} from "./broker-lifecycle.mjs";
import { resolveSpawnSpec, terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin for Antigravity",
  name: "Antigravity",
  version: PLUGIN_MANIFEST.version ?? "1.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitResolved = false;
    this.exitError = null;
    this.transportClosed = false;
    this.transportCloseStarted = false;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    /** @type {Set<(error: Error) => void>} */
    this.exitListeners = new Set();
    this.lineBuffer = "";
    this.transport = "unknown";

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.transportExitPromise = new Promise((resolve) => {
      this.resolveTransportExit = resolve;
    });
  }

  markTransportClosed() {
    if (this.transportClosed) {
      return;
    }
    this.transportClosed = true;
    this.resolveTransportExit(undefined);
  }

  abortTransport() {
    this.markTransportClosed();
  }

  handleProtocolError(error) {
    this.handleExit(error);
    this.abortTransport();
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @param {(error: Error) => void} listener
   * @returns {() => void}
   */
  onExit(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    if (this.exitResolved) {
      const disconnectError = this.exitError ?? new Error("codex app-server connection closed.");
      queueMicrotask(() => {
        try {
          listener(disconnectError);
        } catch {
          // Ignore listener errors.
        }
      });
      return () => {};
    }
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  /**
   * @param {string} method
   * @param {unknown} params
   * @returns {Promise<any>}
   */
  sendRawRequest(method, params) {
    if (this.closed || this.exitResolved) {
      return Promise.reject(this.exitError ?? new Error("codex app-server client is closed."));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params) {
    return this.sendRawRequest(method, params);
  }

  notify(method, params = {}) {
    if (this.closed || this.exitResolved) {
      return;
    }
    try {
      this.sendMessage({ method, params });
    } catch (error) {
      this.handleExit(error instanceof Error ? error : new Error(String(error)));
    }
  }

  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleProtocolError(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.handleProtocolError(createProtocolError("Invalid codex app-server JSONL frame: expected JSON object.", { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleServerRequest(message) {
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.closed = true;
    this.exitError = error ?? null;
    const disconnectError = this.exitError ?? new Error("codex app-server connection closed.");

    for (const pending of this.pending.values()) {
      pending.reject(disconnectError);
    }
    this.pending.clear();

    const listeners = [...this.exitListeners];
    this.exitListeners.clear();
    for (const listener of listeners) {
      try {
        listener(disconnectError);
      } catch {
        // Ignore exit listener errors.
      }
    }

    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
  }

  async initialize() {
    const spawnSpec = resolveSpawnSpec("codex", ["app-server"], {
      env: this.options.env ?? process.env
    });
    this.proc = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: spawnSpec.shell,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spawnSpec.windowsVerbatimArguments)
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stdin.on("error", (error) => {
      if (!this.closed) {
        this.handleExit(error);
      }
    });

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.markTransportClosed();
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.markTransportClosed();
      this.handleExit(detail);
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  abortTransport() {
    if (this.transportCloseStarted || this.transportClosed) {
      return;
    }
    this.transportCloseStarted = true;

    if (this.readline) {
      this.readline.close();
    }

    if (!this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null) {
      this.markTransportClosed();
      return;
    }

    try {
      this.proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }

    setTimeout(() => {
      if (this.transportClosed || !this.proc || this.proc.exitCode !== null) {
        return;
      }
      if (process.platform === "win32") {
        try {
          terminateProcessTree(this.proc.pid);
        } catch {
          // Best-effort cleanup inside an unref'd timer.
        }
      } else {
        try {
          this.proc.kill("SIGTERM");
        } catch {
          // Ignore ESRCH.
        }
      }
    }, 50).unref?.();

    // Escalate if the child process ignores stdin EOF and SIGTERM.
    setTimeout(() => {
      if (this.transportClosed || !this.proc || this.proc.exitCode !== null) {
        return;
      }
      if (process.platform === "win32") {
        try {
          terminateProcessTree(this.proc.pid);
        } catch {
          // Best-effort cleanup.
        }
      } else {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // Ignore ESRCH.
        }
      }
    }, 500).unref?.();
  }

  async close() {
    this.closed = true;
    this.abortTransport();
    await this.transportExitPromise;
    await this.exitPromise;
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (this.closed || this.exitResolved || !stdin || stdin.destroyed || !stdin.writable) {
      throw this.exitError ?? new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }
}

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
    this.brokerToken = options.brokerToken ?? loadBrokerTokenForEndpoint(this.endpoint);
  }

  async initialize() {
    await new Promise((resolve, reject) => {
      let connected = false;
      const target = parseBrokerEndpoint(this.endpoint);
      this.socket = net.createConnection({ path: target.path });
      this.socket.setEncoding("utf8");
      this.socket.on("connect", () => {
        connected = true;
        resolve();
      });
      this.socket.on("data", (chunk) => {
        this.handleChunk(chunk);
      });
      this.socket.on("error", (error) => {
        if (!connected) {
          reject(error);
        }
        this.handleExit(error);
      });
      this.socket.on("close", () => {
        const closeError = this.exitError ?? new Error("codex app-server broker connection closed.");
        if (!connected) {
          reject(closeError);
        }
        this.markTransportClosed();
        this.handleExit(this.exitError);
      });
    });

    if (this.brokerToken) {
      await this.sendRawRequest("broker/auth", { token: this.brokerToken });
    }

    await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  abortTransport() {
    if (this.transportCloseStarted || this.transportClosed) {
      return;
    }
    this.transportCloseStarted = true;

    if (!this.socket || this.socket.destroyed) {
      this.markTransportClosed();
      return;
    }

    if (this.exitError) {
      this.socket.destroy();
      return;
    }

    this.socket.end();
    setTimeout(() => {
      if (!this.transportClosed && this.socket && !this.socket.destroyed) {
        this.socket.destroy();
      }
    }, 150).unref?.();
  }

  async close() {
    this.closed = true;
    this.abortTransport();
    await this.transportExitPromise;
    await this.exitPromise;
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (this.closed || this.exitResolved || !socket || socket.destroyed || !socket.writable) {
      throw this.exitError ?? new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

function isRecoverableBrokerConnectError(error) {
  const code = error?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE") {
    return true;
  }
  const message = String(error?.message ?? "");
  return (
    message.includes("broker connection closed") ||
    message.includes("app-server connection closed") ||
    message.includes("Upstream Codex app-server is not available")
  );
}

export class CodexAppServerClient {
  /**
   * @param {string} cwd
   * @param {CodexAppServerClientOptions} [options]
   */
  static async connect(cwd, options = {}) {
    const env = options.env ?? process.env;
    let brokerEndpoint = null;
    let brokerToken = options.brokerToken ?? null;
    let discoveredSession = null;

    if (!options.disableBroker) {
      const explicitEndpoint =
        options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
      brokerEndpoint = explicitEndpoint;

      if (!brokerEndpoint && options.reuseExistingBroker) {
        discoveredSession = loadBrokerSession(cwd, { env });
        brokerEndpoint = discoveredSession?.endpoint ?? null;
        brokerToken = discoveredSession?.token ?? brokerToken;
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        discoveredSession = await ensureBrokerSession(cwd, { env });
        brokerEndpoint = discoveredSession?.endpoint ?? null;
        brokerToken = discoveredSession?.token ?? brokerToken;
      }
    }

    const client = brokerEndpoint
      ? new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint, brokerToken })
      : new SpawnedCodexAppServerClient(cwd, options);
    try {
      await client.initialize();
      return client;
    } catch (error) {
      const canFallbackToDirect =
        Boolean(brokerEndpoint) &&
        Boolean(discoveredSession) &&
        isRecoverableBrokerConnectError(error);
      if (!canFallbackToDirect) {
        await client.close().catch(() => {});
        throw error;
      }

      await client.close().catch(() => {});
      if (discoveredSession && (discoveredSession.pidFile || Number.isFinite(discoveredSession.pid))) {
        teardownBrokerSession({
          endpoint: discoveredSession.endpoint ?? null,
          pidFile: discoveredSession.pidFile ?? null,
          logFile: discoveredSession.logFile ?? null,
          tokenFile: discoveredSession.tokenFile ?? null,
          sessionDir: discoveredSession.sessionDir ?? null,
          pid: null
        });
        clearBrokerSession(cwd, {
          env,
          instanceId: discoveredSession.instanceId ?? null,
          endpoint: discoveredSession.endpoint ?? null
        });
      }

      const directClient = new SpawnedCodexAppServerClient(cwd, options);
      await directClient.initialize();
      return directClient;
    }
  }
}
