import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { CodexAppServerClient } from "../scripts/lib/app-server.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../scripts/lib/broker-endpoint.mjs";
import {
  BROKER_TOKEN_ENV,
  acquireBrokerLock,
  computeBrokerEnvFingerprint,
  createBrokerSessionDir,
  ensureBrokerSession,
  loadBrokerSession,
  releaseBrokerLock,
  saveBrokerSession,
  sendBrokerShutdown,
  teardownBrokerSession,
  waitForBrokerEndpoint
} from "../scripts/lib/broker-lifecycle.mjs";
import { captureTurn, findLatestTaskThread, runAppServerReview, runAppServerTurn } from "../scripts/lib/codex.mjs";
import { resolveStateDir } from "../scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROKER_SCRIPT = path.join(ROOT, "scripts", "app-server-broker.mjs");

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 40 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function installCustomFakeCodex(binDir, appServerBody) {
  const scriptPath = path.join(binDir, "codex");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli custom-test");
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("custom fake app-server help");
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
${appServerBody}
`;
  writeExecutable(scriptPath, source);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "codex.cmd"), `@echo off\r\nnode "%~dp0codex" %*\r\n`, "utf8");
  }
}

function connectRawJsonSocket(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: target.path });
    socket.setEncoding("utf8");
    const messages = [];
    const waiters = [];
    let buffer = "";
    let closed = false;
    const closePromise = new Promise((res) => {
      socket.once("close", () => {
        closed = true;
        while (waiters.length > 0) {
          const waiter = waiters.shift();
          waiter.reject(new Error("socket closed before message arrived"));
        }
        res();
      });
    });

    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim()) {
          const parsed = JSON.parse(line);
          if (waiters.length > 0) {
            const waiter = waiters.shift();
            waiter.resolve(parsed);
          } else {
            messages.push(parsed);
          }
        }
        idx = buffer.indexOf("\n");
      }
    });

    socket.once("connect", () => {
      resolve({
        socket,
        messages,
        closePromise,
        isClosed: () => closed,
        sendRaw(line) {
          socket.write(line);
        },
        sendJson(obj) {
          socket.write(`${JSON.stringify(obj)}\n`);
        },
        nextMessage(timeoutMs = 3000) {
          if (messages.length > 0) {
            return Promise.resolve(messages.shift());
          }
          if (closed) {
            return Promise.reject(new Error("socket already closed"));
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.indexOf(entry);
              if (i !== -1) {
                waiters.splice(i, 1);
              }
              rej(new Error("Timed out waiting for broker message"));
            }, timeoutMs);
            const entry = {
              resolve(value) {
                clearTimeout(timer);
                res(value);
              },
              reject(error) {
                clearTimeout(timer);
                rej(error);
              }
            };
            waiters.push(entry);
          });
        }
      });
    });
    socket.once("error", reject);
  });
}

test("H5: direct client rejects in-flight captureTurn and subsequent requests when app-server crashes mid-turn", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "crash-mid-turn" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_crash" } } });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_crash", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId: "thr_crash", turn: { id: "turn_crash", status: "inProgress", items: [], error: null } } });
    setTimeout(() => process.exit(42), 80);
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, {
    disableBroker: true,
    env: buildEnv(binDir)
  });

  await assert.rejects(
    () =>
      captureTurn(client, "thr_crash", () =>
        client.request("turn/start", {
          threadId: "thr_crash",
          input: [{ type: "text", text: "crash mid-turn", text_elements: [] }]
        })
      ),
    /exited unexpectedly|connection closed/i
  );

  assert.equal(client.closed, true);
  assert.equal(client.exitResolved, true);
  await assert.rejects(() => client.request("account/read", { refreshToken: false }), /exited unexpectedly|closed/i);
});

test("H5: broker fails active client, exits, and cleans only its own broker.json when upstream app-server crashes", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "broker-crash-test" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_1" } } });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_1", status: "inProgress", items: [], error: null } } });
    setTimeout(() => process.exit(17), 100);
  }
});
`
  );

  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_BROKER_IDLE_MS: "15000"
  };

  const session = await ensureBrokerSession(repo, { env, timeoutMs: 5000 });
  assert.ok(session, "Broker session should start");

  const client = await CodexAppServerClient.connect(repo, {
    env,
    reuseExistingBroker: true
  });
  assert.equal(client.transport, "broker");

  const threadRes = await client.request("thread/start", {
    cwd: repo,
    approvalPolicy: "never",
    sandbox: "read-only",
    ephemeral: true
  });

  await assert.rejects(
    () =>
      captureTurn(client, threadRes.thread.id, () =>
        client.request("turn/start", {
          threadId: threadRes.thread.id,
          input: [{ type: "text", text: "trigger upstream crash", text_elements: [] }]
        })
      ),
    /connection closed|exited unexpectedly/i
  );

  await waitFor(() => !isPidAlive(session.pid), { timeoutMs: 5000 });
  assert.equal(loadBrokerSession(repo, { env }), null);
  assert.equal(fs.existsSync(session.pidFile), false);
});

test("H5 cross-branch invariant: reuseExistingBroker does not delete synthetic broker.json without pid/pidFile", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);

  const fakeEndpoint = createBrokerEndpoint(makeTempDir());
  saveBrokerSession(repo, { endpoint: fakeEndpoint });

  const client = await CodexAppServerClient.connect(repo, {
    env,
    reuseExistingBroker: true
  });
  assert.equal(client.transport, "direct");
  await client.close();

  const stillStored = loadBrokerSession(repo, { env });
  assert.ok(stillStored, "Synthetic broker.json without pid/pidFile must remain intact");
  assert.equal(stillStored.endpoint, fakeEndpoint);
});

test("H6: disconnected client notifications do not leak to subsequent client and dead stream socket is never re-registered", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
let nextThread = 1;
let nextTurn = 1;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "h6-race-test" } });
  } else if (msg.method === "thread/start") {
    const id = "thr_" + nextThread++;
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const text = msg.params.input?.[0]?.text || "";
    const turnId = "turn_" + nextTurn++;
    if (text === "delayed-rpc-disconnect") {
      setTimeout(() => {
        send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
        setTimeout(() => {
          send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m_orphan", text: "ORPHAN_AFTER_AWAIT", phase: "final_answer" } } });
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
        }, 120);
      }, 150);
    } else if (text === "client-a-stream") {
      send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [], error: null } } });
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m_a", text: "LEAKED_FROM_CLIENT_A", phase: "final_answer" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      }, 220);
    } else {
      send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [], error: null } } });
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m_b", text: "CLEAN_CLIENT_B", phase: "final_answer" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      }, 350);
    }
  }
});
`
  );

  const sessionDir = createBrokerSessionDir("cxc-h6-");
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");
  const token = "h6-race-test-token";
  fs.writeFileSync(path.join(sessionDir, "broker.token"), `${token}\n`, { encoding: "utf8", mode: 0o600 });
  const broker = spawn(
    process.execPath,
    [BROKER_SCRIPT, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", pidFile, "--session-dir", sessionDir],
    {
      cwd: repo,
      env: { ...buildEnv(binDir), [BROKER_TOKEN_ENV]: token, CODEX_COMPANION_BROKER_IDLE_MS: "15000" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  t.after(async () => {
    await sendBrokerShutdown(endpoint, { token }).catch(() => {});
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
    }
  });

  assert.equal(await waitForBrokerEndpoint(endpoint, 5000), true);

  // Race B: Client disconnects BEFORE turn/start RPC responds -> broker must NOT register a dead activeStreamSocket.
  const raceConn = await connectRawJsonSocket(endpoint);
  raceConn.sendJson({ id: 0, method: "broker/auth", params: { token } });
  await raceConn.nextMessage();
  raceConn.sendJson({ id: 1, method: "initialize", params: {} });
  await raceConn.nextMessage();
  raceConn.sendJson({ id: 2, method: "thread/start", params: { cwd: repo } });
  const tRace = await raceConn.nextMessage();
  raceConn.sendJson({
    id: 3,
    method: "turn/start",
    params: { threadId: tRace.result.thread.id, input: [{ type: "text", text: "delayed-rpc-disconnect" }] }
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  raceConn.socket.destroy();
  await raceConn.closePromise;
  // Wait for upstream turn/start response to land on broker after socket is dead.
  await new Promise((resolve) => setTimeout(resolve, 200));

  // Race A: Client A starts a stream, disconnects mid-turn; Client B starts immediately and must NOT receive Client A's notifications or BUSY.
  const connA = await connectRawJsonSocket(endpoint);
  connA.sendJson({ id: 0, method: "broker/auth", params: { token } });
  await connA.nextMessage();
  connA.sendJson({ id: 1, method: "initialize", params: {} });
  await connA.nextMessage();
  connA.sendJson({ id: 2, method: "thread/start", params: { cwd: repo } });
  const threadA = (await connA.nextMessage()).result.thread.id;
  connA.sendJson({
    id: 3,
    method: "turn/start",
    params: { threadId: threadA, input: [{ type: "text", text: "client-a-stream" }] }
  });
  const startA = await connA.nextMessage();
  assert.ok(startA.result?.turn?.id, "Client A should not be blocked by dead raceConn socket");
  connA.socket.destroy();
  await connA.closePromise;

  const connB = await connectRawJsonSocket(endpoint);
  connB.sendJson({ id: 0, method: "broker/auth", params: { token } });
  await connB.nextMessage();
  connB.sendJson({ id: 1, method: "initialize", params: {} });
  await connB.nextMessage();
  connB.sendJson({ id: 2, method: "thread/start", params: { cwd: repo } });
  const threadB = (await connB.nextMessage()).result.thread.id;
  connB.sendJson({
    id: 3,
    method: "turn/start",
    params: { threadId: threadB, input: [{ type: "text", text: "client-b-stream" }] }
  });

  const receivedForB = [];
  let completedB = false;
  while (!completedB) {
    const msg = await connB.nextMessage(4000);
    receivedForB.push(msg);
    if (msg.method === "turn/completed" && msg.params?.threadId === threadB) {
      completedB = true;
    }
  }
  connB.socket.end();

  const serialized = JSON.stringify(receivedForB);
  assert.doesNotMatch(serialized, /LEAKED_FROM_CLIENT_A/);
  assert.doesNotMatch(serialized, /ORPHAN_AFTER_AWAIT/);
  assert.match(serialized, /CLEAN_CLIENT_B/);
});

test("H7: normal single-thread turn waits for delayed turn/completed(failed) after final_answer instead of inferring success", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "delayed-fail-test" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_fail" } } });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_fail", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId: "thr_fail", turn: { id: "turn_fail", status: "inProgress", items: [], error: null } } });
    send({ method: "item/completed", params: { threadId: "thr_fail", turnId: "turn_fail", item: { type: "agentMessage", id: "m1", text: "Looks done", phase: "final_answer" } } });
    setTimeout(() => {
      send({
        method: "turn/completed",
        params: {
          threadId: "thr_fail",
          turn: {
            id: "turn_fail",
            status: "failed",
            items: [],
            error: { message: "Delayed server failure", codexErrorInfo: null, additionalDetails: null }
          }
        }
      });
    }, 600);
  }
});
`
  );

  const env = buildEnv(binDir);
  const result = await runAppServerTurn(repo, {
    prompt: "test delayed failure",
    env
  });

  assert.equal(result.status, 1);
  assert.equal(result.turn?.status, "failed");
  assert.equal(result.error?.message, "Delayed server failure");
  assert.equal(result.ephemeral, true);
  assert.equal(result.resumable, false);

  const session = loadBrokerSession(repo, { env });
  if (session?.endpoint) {
    await sendBrokerShutdown(session.endpoint);
  }
});

test("H7: subagent turn consults thread/read and honors delayed failure instead of inferring success", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
let turnStatus = "inProgress";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "subagent-delayed-fail" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_main" } } });
  } else if (msg.method === "thread/read") {
    send({
      id: msg.id,
      result: {
        thread: {
          id: "thr_main",
          status: turnStatus === "inProgress" ? { type: "active", activeFlags: [] } : { type: "idle" },
          turns: [{ id: "turn_main", status: turnStatus, items: [], error: turnStatus === "failed" ? { message: "Subagent post-check failed", codexErrorInfo: null, additionalDetails: null } : null }]
        }
      }
    });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_main", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId: "thr_main", turn: { id: "turn_main", status: "inProgress", items: [], error: null } } });
    send({ method: "item/started", params: { threadId: "thr_main", turnId: "turn_main", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "inProgress", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "turn/started", params: { threadId: "thr_sub", turn: { id: "turn_sub", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/completed", params: { threadId: "thr_sub", turn: { id: "turn_sub", status: "completed", items: [], error: null } } });
    send({ method: "item/completed", params: { threadId: "thr_main", turnId: "turn_main", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "completed", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_main", turnId: "turn_main", item: { type: "agentMessage", id: "m_main", text: "Draft answer", phase: "final_answer" } } });
    setTimeout(() => {
      turnStatus = "failed";
      send({
        method: "turn/completed",
        params: {
          threadId: "thr_main",
          turn: { id: "turn_main", status: "failed", items: [], error: { message: "Subagent post-check failed", codexErrorInfo: null, additionalDetails: null } }
        }
      });
    }, 500);
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, {
    disableBroker: true,
    env: buildEnv(binDir)
  });

  try {
    const state = await captureTurn(
      client,
      "thr_main",
      () =>
        client.request("turn/start", {
          threadId: "thr_main",
          input: [{ type: "text", text: "subagent delayed fail", text_elements: [] }]
        }),
      { inferredCompletionDelayMs: 120 }
    );
    assert.equal(state.finalTurn?.status, "failed");
    assert.equal(state.inferredCompletion, false);
  } finally {
    await client.close();
  }
});

test("M1: concurrent ensureBrokerSession cold starts serialize to one broker and startup timeout kills spawned child", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_BROKER_IDLE_MS: "15000"
  };

  const sessions = await Promise.all([
    ensureBrokerSession(repo, { env, timeoutMs: 8000 }),
    ensureBrokerSession(repo, { env, timeoutMs: 8000 }),
    ensureBrokerSession(repo, { env, timeoutMs: 8000 })
  ]);

  assert.ok(sessions[0], "First cold start should succeed");
  assert.equal(sessions[1]?.endpoint, sessions[0].endpoint);
  assert.equal(sessions[2]?.endpoint, sessions[0].endpoint);
  assert.equal(sessions[1]?.instanceId, sessions[0].instanceId);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  await sendBrokerShutdown(sessions[0].endpoint);
  await waitFor(() => !isPidAlive(sessions[0].pid), { timeoutMs: 5000 });

  // Startup timeout must kill the newly spawned broker child even without explicit killProcess option.
  const hangRepo = makeTempDir();
  const hangScriptDir = makeTempDir();
  const hangPidOut = path.join(hangScriptDir, "spawned.pid");
  const hangScript = path.join(hangScriptDir, "hang-broker.mjs");
  fs.writeFileSync(
    hangScript,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(hangPidOut)}, String(process.pid), "utf8");\nsetInterval(() => {}, 1000);\n`,
    "utf8"
  );

  const timedOutSession = await ensureBrokerSession(hangRepo, {
    scriptPath: hangScript,
    timeoutMs: 300
  });
  assert.equal(timedOutSession, null);
  assert.equal(fs.existsSync(hangPidOut), true);
  const spawnedPid = Number(fs.readFileSync(hangPidOut, "utf8").trim());
  assert.ok(Number.isFinite(spawnedPid));
  await waitFor(() => !isPidAlive(spawnedPid), { timeoutMs: 5000 });
});

test("M1: teardownBrokerSession defaults killProcess to terminateProcessTree when numeric pid is provided", async () => {
  const dir = makeTempDir();
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  sleeper.unref();

  teardownBrokerSession({
    pidFile: path.join(dir, "broker.pid"),
    logFile: path.join(dir, "broker.log"),
    sessionDir: dir,
    pid: sleeper.pid
  });

  await waitFor(() => !isPidAlive(sleeper.pid), { timeoutMs: 5000 });
});

test("M2: differing CODEX_HOME or provider credentials do not reuse active broker and never write secrets to broker.json", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const homeA = makeTempDir();
  const homeB = makeTempDir();
  const envA = {
    ...buildEnv(binDir),
    CODEX_HOME: homeA,
    OPENAI_API_KEY: "sk-super-secret-value-a",
    CODEX_COMPANION_BROKER_IDLE_MS: "15000"
  };
  const envB = {
    ...buildEnv(binDir),
    CODEX_HOME: homeB,
    OPENAI_API_KEY: "sk-super-secret-value-b",
    CODEX_COMPANION_BROKER_IDLE_MS: "15000"
  };

  assert.notEqual(computeBrokerEnvFingerprint(envA), computeBrokerEnvFingerprint(envB));
  assert.equal(
    computeBrokerEnvFingerprint(envA),
    computeBrokerEnvFingerprint({ ...envA, CODEX_COMPANION_BROKER_IDLE_MS: "99999" })
  );

  const sessionA = await ensureBrokerSession(repo, { env: envA, timeoutMs: 5000 });
  assert.ok(sessionA, "Session A broker should start");

  const brokerJsonRaw = fs.readFileSync(path.join(resolveStateDir(repo), "broker.json"), "utf8");
  assert.doesNotMatch(brokerJsonRaw, /sk-super-secret-value-a/);

  // Environment B must NOT reuse A's broker and must NOT kill/clobber A's broker.
  assert.equal(loadBrokerSession(repo, { env: envB }), null);
  assert.equal(await ensureBrokerSession(repo, { env: envB, timeoutMs: 5000 }), null);

  const clientB = await CodexAppServerClient.connect(repo, { env: envB });
  assert.equal(clientB.transport, "direct");
  await clientB.close();

  // Session A's broker must still be alive and registered.
  const stillA = loadBrokerSession(repo, { env: envA });
  assert.equal(stillA?.instanceId, sessionA.instanceId);
  assert.equal(isPidAlive(sessionA.pid), true);

  await sendBrokerShutdown(sessionA.endpoint);
  await waitFor(() => !isPidAlive(sessionA.pid), { timeoutMs: 5000 });
});

test("M3: broker enforces frame limits, object validation, method allowlist, and token auth without crashing", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  if (process.platform !== "win32") {
    const dir = createBrokerSessionDir("cxc-perm-");
    const mode = fs.statSync(dir).mode & 0o777;
    assert.equal(mode, 0o700);
    fs.rmdirSync(dir);
  }

  const sessionDir = createBrokerSessionDir("cxc-m3-");
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");
  const token = "secret-broker-instance-token-123";
  fs.writeFileSync(path.join(sessionDir, "broker.token"), `${token}\n`, { encoding: "utf8", mode: 0o600 });

  const broker = spawn(
    process.execPath,
    [BROKER_SCRIPT, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", pidFile, "--session-dir", sessionDir],
    {
      cwd: repo,
      env: {
        ...buildEnv(binDir),
        [BROKER_TOKEN_ENV]: token,
        CODEX_COMPANION_BROKER_IDLE_MS: "15000",
        CODEX_COMPANION_BROKER_MAX_FRAME_BYTES: "256"
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  t.after(async () => {
    await sendBrokerShutdown(endpoint, { token }).catch(() => {});
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
    }
  });

  assert.equal(await waitForBrokerEndpoint(endpoint, 5000), true);

  // 1. Unauthorized broker/shutdown must be rejected and broker stays alive.
  const unauthShutdown = await connectRawJsonSocket(endpoint);
  unauthShutdown.sendJson({ id: 1, method: "broker/shutdown", params: { token: "wrong-token" } });
  const unauthResp = await unauthShutdown.nextMessage();
  assert.equal(unauthResp.error?.code, -32003);
  await unauthShutdown.closePromise;
  assert.equal(broker.exitCode, null);

  // 2. Non-object JSON frames (null, array, primitive) must close only the bad socket.
  for (const badFrame of ["null\n", "[]\n", "\"hello\"\n", "{not-json\n"]) {
    const badConn = await connectRawJsonSocket(endpoint);
    badConn.sendRaw(badFrame);
    const errMsg = await badConn.nextMessage();
    assert.ok(errMsg.error, `Expected JSON-RPC error for frame ${badFrame}`);
    await badConn.closePromise;
    assert.equal(broker.exitCode, null);
  }

  // 3. Oversized frame (> 256 bytes) must close only the offending socket.
  const bigConn = await connectRawJsonSocket(endpoint);
  bigConn.sendRaw(`${"x".repeat(400)}\n`);
  const bigErr = await bigConn.nextMessage();
  assert.match(bigErr.error?.message ?? "", /maximum frame size/i);
  await bigConn.closePromise;
  assert.equal(broker.exitCode, null);

  // 4. Authenticated client works normally and disallowed RPC methods are rejected with -32601.
  const goodConn = await connectRawJsonSocket(endpoint);
  goodConn.sendJson({ id: 1, method: "broker/auth", params: { token } });
  const authRes = await goodConn.nextMessage();
  assert.equal(authRes.result?.authenticated, true);

  goodConn.sendJson({ id: 2, method: "initialize", params: {} });
  const initRes = await goodConn.nextMessage();
  assert.equal(initRes.result?.userAgent, "codex-companion-broker");

  goodConn.sendJson({ id: 3, method: "fs/writeFile", params: { path: "/tmp/pwn", content: "bad" } });
  const blockedRes = await goodConn.nextMessage();
  assert.equal(blockedRes.error?.code, -32601);
  assert.match(blockedRes.error?.message ?? "", /not allowed/i);

  goodConn.sendJson({ id: 4, method: "account/read", params: { refreshToken: false } });
  const allowedRes = await goodConn.nextMessage();
  assert.equal(allowedRes.result?.account?.type, "chatgpt");
  goodConn.socket.end();
  await goodConn.closePromise;

  // 5. sendBrokerShutdown(endpoint) auto-loads broker.token from sessionDir and shuts down cleanly.
  await sendBrokerShutdown(endpoint);
  await waitFor(() => broker.exitCode === 0, { timeoutMs: 5000 });
});

test("H5: broker crash shutdown does not delete broker.json owned by a newer instanceId", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "crash-instance-test" } });
  } else if (msg.method === "account/read") {
    send({ id: msg.id, result: { account: null, requiresOpenaiAuth: false } });
    setTimeout(() => process.exit(23), 80);
  }
});
`
  );

  const env = { ...buildEnv(binDir), CODEX_COMPANION_BROKER_IDLE_MS: "15000" };
  const session = await ensureBrokerSession(repo, { env, timeoutMs: 5000 });
  assert.ok(session);

  // Overwrite broker.json with a newer instanceId before the old broker's upstream exits.
  const newerRecord = {
    endpoint: createBrokerEndpoint(makeTempDir()),
    instanceId: "newer-instance-id-999"
  };
  saveBrokerSession(repo, newerRecord);

  // Trigger upstream crash on the old broker.
  const client = await CodexAppServerClient.connect(repo, {
    env,
    brokerEndpoint: session.endpoint,
    brokerToken: session.token
  });
  await client.request("account/read", { refreshToken: false });
  await waitFor(() => !isPidAlive(session.pid), { timeoutMs: 5000 });
  await client.close().catch(() => {});

  const remaining = loadBrokerSession(repo, { env });
  assert.equal(remaining?.instanceId, "newer-instance-id-999");
});

test("M3: broker handshake timeout closes idle unauthenticated socket without killing broker", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const sessionDir = createBrokerSessionDir("cxc-hs-");
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");
  const token = "handshake-token-xyz";
  fs.writeFileSync(path.join(sessionDir, "broker.token"), `${token}\n`, { encoding: "utf8", mode: 0o600 });

  const broker = spawn(
    process.execPath,
    [BROKER_SCRIPT, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", pidFile, "--session-dir", sessionDir],
    {
      cwd: repo,
      env: {
        ...buildEnv(binDir),
        [BROKER_TOKEN_ENV]: token,
        CODEX_COMPANION_BROKER_IDLE_MS: "15000",
        CODEX_COMPANION_BROKER_HANDSHAKE_TIMEOUT_MS: "250"
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  t.after(async () => {
    await sendBrokerShutdown(endpoint, { token }).catch(() => {});
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
    }
  });

  assert.equal(await waitForBrokerEndpoint(endpoint, 5000), true);

  const silentConn = await connectRawJsonSocket(endpoint);
  const timeoutMsg = await silentConn.nextMessage(3000);
  assert.match(timeoutMsg.error?.message ?? "", /handshake timed out/i);
  await silentConn.closePromise;
  assert.equal(broker.exitCode, null);

  await sendBrokerShutdown(endpoint, { token });
  await waitFor(() => broker.exitCode === 0, { timeoutMs: 5000 });
});

test("H7: error notification cancels subagent inferred completion so turn waits for real failure", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "error-cancels-infer" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_err" } } });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_err", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId: "thr_err", turn: { id: "turn_err", status: "inProgress", items: [], error: null } } });
    send({ method: "item/started", params: { threadId: "thr_err", turnId: "turn_err", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "inProgress", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_err", turnId: "turn_err", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "completed", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_err", turnId: "turn_err", item: { type: "agentMessage", id: "m1", text: "Partial answer", phase: "final_answer" } } });
    setTimeout(() => {
      send({ method: "error", params: { threadId: "thr_err", turnId: "turn_err", error: { message: "Fatal turn error", codexErrorInfo: null, additionalDetails: null }, willRetry: false } });
    }, 40);
    setTimeout(() => {
      send({ method: "turn/completed", params: { threadId: "thr_err", turn: { id: "turn_err", status: "failed", items: [], error: { message: "Fatal turn error", codexErrorInfo: null, additionalDetails: null } } } });
    }, 300);
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, {
    disableBroker: true,
    env: buildEnv(binDir)
  });
  try {
    const state = await captureTurn(
      client,
      "thr_err",
      () =>
        client.request("turn/start", {
          threadId: "thr_err",
          input: [{ type: "text", text: "error cancels infer", text_elements: [] }]
        }),
      { inferredCompletionDelayMs: 120 }
    );
    assert.equal(state.finalTurn?.status, "failed");
    assert.equal(state.inferredCompletion, false);
  } finally {
    await client.close();
  }
});

test("L2 metadata: runAppServerReview and runAppServerTurn expose ephemeral/resumable flags accurately", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello world\n");

  const env = buildEnv(binDir);
  const reviewRes = await runAppServerReview(repo, {
    target: { type: "uncommittedChanges" },
    env
  });
  assert.equal(reviewRes.status, 0);
  assert.equal(reviewRes.ephemeral, true);
  assert.equal(reviewRes.resumable, false);

  const persistedTurn = await runAppServerTurn(repo, {
    prompt: "persistent task",
    persistThread: true,
    env
  });
  assert.equal(persistedTurn.status, 0);
  assert.equal(persistedTurn.ephemeral, false);
  assert.equal(persistedTurn.resumable, true);

  const ephemeralTurn = await runAppServerTurn(repo, {
    prompt: "ephemeral task",
    persistThread: false,
    env
  });
  assert.equal(ephemeralTurn.status, 0);
  assert.equal(ephemeralTurn.ephemeral, true);
  assert.equal(ephemeralTurn.resumable, false);

  const session = loadBrokerSession(repo, { env });
  if (session?.endpoint) {
    await sendBrokerShutdown(session.endpoint);
  }
});

test("R2-H2: subagent probe retries after inProgress and completes strictly via second thread/read without turn/completed", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const counterFile = path.join(binDir, "thread-read-count.txt");
  installCustomFakeCodex(
    binDir,
    `
let readCalls = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-h2-retry" } });
  } else if (msg.method === "thread/read") {
    readCalls += 1;
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(readCalls), "utf8");
    const status = readCalls === 1 ? "inProgress" : "completed";
    send({
      id: msg.id,
      result: {
        thread: {
          id: "thr_retry",
          status: status === "inProgress" ? { type: "active", activeFlags: [] } : { type: "idle" },
          turns: [{ id: "turn_current", status, items: [], error: null }]
        }
      }
    });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_current", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId: "thr_retry", turn: { id: "turn_current", status: "inProgress", items: [], error: null } } });
    send({ method: "item/started", params: { threadId: "thr_retry", turnId: "turn_current", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "inProgress", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "turn/started", params: { threadId: "thr_sub", turn: { id: "turn_sub", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/completed", params: { threadId: "thr_sub", turn: { id: "turn_sub", status: "completed", items: [], error: null } } });
    send({ method: "item/completed", params: { threadId: "thr_retry", turnId: "turn_current", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "completed", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_retry", turnId: "turn_current", item: { type: "agentMessage", id: "m1", text: "Answer", phase: "final_answer" } } });
    // Intentionally never emit turn/completed for thr_retry.
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, { disableBroker: true, env: buildEnv(binDir) });
  try {
    const state = await captureTurn(
      client,
      "thr_retry",
      () =>
        client.request("turn/start", {
          threadId: "thr_retry",
          input: [{ type: "text", text: "retry probe", text_elements: [] }]
        }),
      { inferredCompletionDelayMs: 30, inferredCompletionTimeoutMs: 3000 }
    );
    assert.equal(state.finalTurn?.id, "turn_current");
    assert.equal(state.finalTurn?.status, "completed");
    assert.equal(state.inferredCompletion, false);
    assert.ok(Number(fs.readFileSync(counterFile, "utf8")) >= 2, "Expected at least 2 thread/read probes");
  } finally {
    await client.close();
  }
});

test("R2-H2: resumed collaborative turn never borrows previous completed turn and fails unconfirmed on deadline", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-h2-no-borrow" } });
  } else if (msg.method === "thread/read") {
    // Only contains a previous completed turn while thread status is idle.
    send({
      id: msg.id,
      result: {
        thread: {
          id: "thr_resumed",
          status: { type: "idle" },
          turns: [{ id: "previous", status: "completed", items: [], error: null }]
        }
      }
    });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "current", status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId: "thr_resumed", turn: { id: "current", status: "inProgress", items: [], error: null } } });
    send({ method: "item/started", params: { threadId: "thr_resumed", turnId: "current", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "inProgress", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_resumed", turnId: "current", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "completed", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_resumed", turnId: "current", item: { type: "agentMessage", id: "m1", text: "Answer", phase: "final_answer" } } });
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, { disableBroker: true, env: buildEnv(binDir) });
  try {
    const state = await captureTurn(
      client,
      "thr_resumed",
      () =>
        client.request("turn/start", {
          threadId: "thr_resumed",
          input: [{ type: "text", text: "resumed no borrow", text_elements: [] }]
        }),
      { inferredCompletionDelayMs: 20, inferredCompletionTimeoutMs: 120, isResumedThread: true }
    );
    assert.equal(state.finalTurn?.id, "current");
    assert.equal(state.finalTurn?.status, "failed");
    assert.match(String(state.error?.message ?? ""), /could not be confirmed/i);
  } finally {
    await client.close();
  }
});

test("R2-H2: resumed collaborative turn does not infer success when thread/read returns -32601", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-h2-resumed-32601" } });
  } else if (msg.method === "thread/read") {
    send({ id: msg.id, error: { code: -32601, message: "Unsupported method: thread/read" } });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "current_r", status: "inProgress", items: [], error: null } } });
    send({ method: "item/started", params: { threadId: "thr_r", turnId: "current_r", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "inProgress", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_r", turnId: "current_r", item: { type: "collabAgentToolCall", id: "c1", tool: "wait", status: "completed", receiverThreadIds: ["thr_sub"] } } });
    send({ method: "item/completed", params: { threadId: "thr_r", turnId: "current_r", item: { type: "agentMessage", id: "m1", text: "Answer", phase: "final_answer" } } });
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, { disableBroker: true, env: buildEnv(binDir) });
  try {
    const state = await captureTurn(
      client,
      "thr_r",
      () =>
        client.request("turn/start", {
          threadId: "thr_r",
          input: [{ type: "text", text: "resumed unsupported", text_elements: [] }]
        }),
      { inferredCompletionDelayMs: 20, inferredCompletionTimeoutMs: 500, isResumedThread: true }
    );
    assert.equal(state.finalTurn?.status, "failed");
    assert.match(String(state.error?.message ?? ""), /unsupported/i);
  } finally {
    await client.close();
  }
});

test("R2-M1: transport exit before startRequest resolves produces zero unhandledRejection events", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-m1-early-exit" } });
  } else if (msg.method === "turn/start") {
    // Exit immediately BEFORE replying to turn/start.
    process.exit(19);
  }
});
`
  );

  const unhandled = [];
  const listener = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    const client = await CodexAppServerClient.connect(repo, { disableBroker: true, env: buildEnv(binDir) });
    await assert.rejects(
      () =>
        captureTurn(client, "thr_early", () =>
          client.request("turn/start", {
            threadId: "thr_early",
            input: [{ type: "text", text: "crash before start reply", text_elements: [] }]
          })
        ),
      /exited unexpectedly|connection closed/i
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(unhandled.length, 0, `Unexpected unhandledRejection(s): ${unhandled.map(String).join("; ")}`);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("R2-M2: malformed JSON from live direct app-server and broker still closes live transport on close()", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pidOut = path.join(binDir, "bad-json.pid");
  installCustomFakeCodex(
    binDir,
    `
fs.writeFileSync(${JSON.stringify(pidOut)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
// Ignore stdin EOF so close() must actively terminate the child process (bounded self-exit safety net).
setTimeout(() => process.exit(0), 10000);
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-m2-bad-json" } });
  } else if (msg.method === "account/read") {
    process.stdout.write("{not-valid-json\\n");
  }
});
`
  );

  const client = await CodexAppServerClient.connect(repo, { disableBroker: true, env: buildEnv(binDir) });
  const spawnedProcPid = client.proc?.pid;
  const childPid = Number(fs.readFileSync(pidOut, "utf8").trim());
  t.after(() => {
    if (Number.isInteger(childPid) && isPidAlive(childPid)) {
      try {
        process.kill(childPid, "SIGTERM");
      } catch {
        // Ignore already-exited grandchild in Windows cmd.exe sandbox.
      }
    }
  });

  await assert.rejects(() => client.request("account/read", { refreshToken: false }), /Failed to parse/i);
  await client.close();

  assert.equal(client.transportClosed, true);
  assert.ok(Number.isInteger(spawnedProcPid));
  await waitFor(() => !isPidAlive(spawnedProcPid), { timeoutMs: 5000 });
  if (process.platform !== "win32") {
    await waitFor(() => !isPidAlive(childPid), { timeoutMs: 5000 });
  }

  // Also verify BrokerCodexAppServerClient physically closes a live socket after bad JSON.
  const sockDir = createBrokerSessionDir("cxc-r2m2-sock-");
  const fakeEndpoint = createBrokerEndpoint(sockDir);
  const target = parseBrokerEndpoint(fakeEndpoint);
  let peerClosed = false;
  const rawServer = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("close", () => {
      peerClosed = true;
    });
    socket.on("data", (chunk) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) {
          idx = buf.indexOf("\n");
          continue;
        }
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { userAgent: "fake-bad-broker" } })}\n`);
        } else if (msg.method === "account/read") {
          // Send bad JSON and intentionally keep the server-side socket open.
          socket.write("{not-valid-json\n");
        }
        idx = buf.indexOf("\n");
      }
    });
  });
  await new Promise((resolve) => rawServer.listen(target.path, resolve));
  t.after(() => {
    rawServer.close();
    teardownBrokerSession({ endpoint: fakeEndpoint, sessionDir: sockDir, pid: null });
  });

  const brokerClient = await CodexAppServerClient.connect(repo, { brokerEndpoint: fakeEndpoint });
  await assert.rejects(() => brokerClient.request("account/read", { refreshToken: false }), /Failed to parse/i);
  await brokerClient.close();
  assert.equal(brokerClient.transportClosed, true);
  await waitFor(() => peerClosed, { timeoutMs: 3000 });
});

test("R2-M2: ensureBrokerSession cleans up spawned broker and sessionDir when saveBrokerSession throws", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  let capturedSession = null;
  await assert.rejects(
    () =>
      ensureBrokerSession(repo, {
        env: { ...buildEnv(binDir), CODEX_COMPANION_BROKER_IDLE_MS: "15000" },
        timeoutMs: 5000,
        saveBrokerSession(_cwd, session) {
          capturedSession = session;
          throw new Error("Simulated save failure");
        }
      }),
    /Simulated save failure/
  );

  assert.ok(capturedSession?.pid, "Expected broker to have spawned before save failed");
  await waitFor(() => !isPidAlive(capturedSession.pid), { timeoutMs: 5000 });
  assert.equal(fs.existsSync(capturedSession.sessionDir), false);
});

test("R2-H3: broker lock never steals from a live holder exceeding stale age and serializes dead-lock reclamation", async (t) => {
  const repo = makeTempDir();
  const stateDir = resolveStateDir(repo);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, "broker.lock");

  // 1. Live holder with old createdAt (60s ago) must NOT be preempted.
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: repo,
    stdio: "ignore",
    windowsHide: true
  });
  t.after(() => {
    if (sleeper.exitCode === null) {
      sleeper.kill("SIGTERM");
    }
  });
  const liveToken = "live-holder-token-keep";
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: sleeper.pid, token: liveToken, createdAt: Date.now() - 60_000 }),
    "utf8"
  );

  const stolen = await acquireBrokerLock(lockFile, 200);
  assert.equal(stolen, null, "Contender must not steal lock from a live holder");
  const afterAttempt = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(afterAttempt.token, liveToken);

  // Release with mismatched token must NOT delete the live holder's lock.
  releaseBrokerLock(lockFile, "wrong-token");
  assert.equal(fs.existsSync(lockFile), true);

  // 2. Dead-PID lock reclaimed concurrently by two contenders -> strictly one wins without deleting winner's lock.
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: 999999, token: "dead-owner-token", createdAt: Date.now() - 60_000 }),
    "utf8"
  );
  const [token1, token2] = await Promise.all([
    acquireBrokerLock(lockFile, 300),
    acquireBrokerLock(lockFile, 300)
  ]);
  const winners = [token1, token2].filter(Boolean);
  assert.equal(winners.length, 1, "Exactly one contender should hold the reclaimed lock");
  const winnerMeta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  assert.equal(winnerMeta.token, winners[0]);
  releaseBrokerLock(lockFile, winners[0]);
  assert.equal(fs.existsSync(lockFile), false);
});

test("R2-H4: teardownBrokerSession refuses to delete files outside validated sessionDir", () => {
  const sessionDir = createBrokerSessionDir("cxc-h4-");
  const outsideDir = makeTempDir();
  const outsideFile = path.join(outsideDir, "precious.txt");
  const insidePidFile = path.join(sessionDir, "broker.pid");
  fs.writeFileSync(outsideFile, "keep me", "utf8");
  fs.writeFileSync(insidePidFile, "12345\n", "utf8");

  teardownBrokerSession({
    sessionDir,
    pidFile: outsideFile,
    logFile: outsideFile,
    tokenFile: outsideFile,
    pid: null
  });

  assert.equal(fs.existsSync(outsideFile), true, "External file must never be deleted by teardown");
  assert.equal(fs.existsSync(insidePidFile), false, "Canonical file inside trusted sessionDir should be removed");
  assert.equal(fs.existsSync(sessionDir), false, "Trusted empty sessionDir should be removed");
});

test("R2-H1: ensureBrokerSession does not kill an unverified live PID from stale broker.json", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const unrelatedSleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: repo,
    stdio: "ignore",
    windowsHide: true
  });
  t.after(() => {
    if (unrelatedSleeper.exitCode === null) {
      unrelatedSleeper.kill("SIGTERM");
    }
  });

  const staleSessionDir = createBrokerSessionDir("cxc-stale-h1-");
  const stalePidFile = path.join(staleSessionDir, "broker.pid");
  fs.writeFileSync(stalePidFile, `${unrelatedSleeper.pid}\n`, "utf8");

  // Dead endpoint + live unrelated PID + missing processIdentity -> must NOT kill unrelatedSleeper.
  saveBrokerSession(repo, {
    endpoint: createBrokerEndpoint(staleSessionDir),
    pidFile: stalePidFile,
    logFile: path.join(staleSessionDir, "broker.log"),
    sessionDir: staleSessionDir,
    pid: unrelatedSleeper.pid,
    instanceId: "stale-unverified-instance"
  });

  const env = { ...buildEnv(binDir), CODEX_COMPANION_BROKER_IDLE_MS: "15000" };
  const newSession = await ensureBrokerSession(repo, { env, timeoutMs: 5000 });
  assert.ok(newSession, "Should recover and spawn a fresh broker");
  assert.equal(isPidAlive(unrelatedSleeper.pid), true, "Unverified live PID must NOT be killed");

  await sendBrokerShutdown(newSession.endpoint, { token: newSession.token });
  await waitFor(() => !isPidAlive(newSession.pid), { timeoutMs: 5000 });
});

test("R2-H5: late orphaned subthread thread/started and stale turnId on shared thread do not leak to new client", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
let turnCounter = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-h5-late-subthread" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_shared" } } });
  } else if (msg.method === "turn/start") {
    turnCounter += 1;
    const text = msg.params.input?.[0]?.text || "";
    const threadId = msg.params.threadId;
    const turnId = "turn_" + turnCounter;
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [], error: null } } });
    if (text === "client-a-orphan") {
      // Emit a late subthread + late shared-thread notification AFTER Client B starts streaming.
      setTimeout(() => {
        send({ method: "thread/started", params: { thread: { id: "thr_late_orphan_sub", name: "orphan-sub" } } });
        send({ method: "turn/started", params: { threadId: "thr_late_orphan_sub", turn: { id: "turn_orphan_sub", status: "inProgress", items: [], error: null } } });
        send({ method: "item/completed", params: { threadId: "thr_late_orphan_sub", turnId: "turn_orphan_sub", item: { type: "agentMessage", id: "m_os", text: "LEAKED_LATE_SUBTHREAD", phase: "final_answer" } } });
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m_old_turn", text: "LEAKED_OLD_TURN_ON_SHARED_THREAD", phase: "final_answer" } } });
      }, 140);
    } else if (text === "client-b-shared") {
      setTimeout(() => {
        send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m_b", text: "CLEAN_TURN_2", phase: "final_answer" } } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      }, 280);
    }
  }
});
`
  );

  const sessionDir = createBrokerSessionDir("cxc-r2h5-");
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");
  const token = "r2-h5-token";
  fs.writeFileSync(path.join(sessionDir, "broker.token"), `${token}\n`, { encoding: "utf8", mode: 0o600 });

  const broker = spawn(
    process.execPath,
    [BROKER_SCRIPT, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", pidFile, "--session-dir", sessionDir],
    {
      cwd: repo,
      env: { ...buildEnv(binDir), [BROKER_TOKEN_ENV]: token, CODEX_COMPANION_BROKER_IDLE_MS: "15000" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  t.after(async () => {
    await sendBrokerShutdown(endpoint, { token }).catch(() => {});
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
    }
  });

  assert.equal(await waitForBrokerEndpoint(endpoint, 5000), true);

  const connA = await connectRawJsonSocket(endpoint);
  connA.sendJson({ id: 1, method: "broker/auth", params: { token } });
  await connA.nextMessage();
  connA.sendJson({ id: 2, method: "initialize", params: {} });
  await connA.nextMessage();
  connA.sendJson({ id: 3, method: "thread/start", params: { cwd: repo } });
  await connA.nextMessage();
  connA.sendJson({
    id: 4,
    method: "turn/start",
    params: { threadId: "thr_shared", input: [{ type: "text", text: "client-a-orphan" }] }
  });
  await connA.nextMessage();
  connA.socket.destroy();
  await connA.closePromise;

  const connB = await connectRawJsonSocket(endpoint);
  connB.sendJson({ id: 1, method: "broker/auth", params: { token } });
  await connB.nextMessage();
  connB.sendJson({ id: 2, method: "initialize", params: {} });
  await connB.nextMessage();
  connB.sendJson({
    id: 3,
    method: "turn/start",
    params: { threadId: "thr_shared", input: [{ type: "text", text: "client-b-shared" }] }
  });

  const receivedB = [];
  let doneB = false;
  while (!doneB) {
    const msg = await connB.nextMessage(4000);
    receivedB.push(msg);
    if (msg.method === "turn/completed" && msg.params?.threadId === "thr_shared") {
      doneB = true;
    }
  }
  connB.socket.end();

  const serialized = JSON.stringify(receivedB);
  assert.doesNotMatch(serialized, /LEAKED_LATE_SUBTHREAD/);
  assert.doesNotMatch(serialized, /LEAKED_OLD_TURN_ON_SHARED_THREAD/);
  assert.doesNotMatch(serialized, /thr_late_orphan_sub/);
  assert.match(serialized, /CLEAN_TURN_2/);
});

test("R2-M5: envFingerprint detects isolated CODEX_HOME, CUSTOM_PROVIDER_KEY, config env_key, and unknown-fingerprint fallback", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const home1 = makeTempDir();
  const home2 = makeTempDir();
  const baseEnv = { ...buildEnv(binDir), CODEX_HOME: home1 };

  // Independent CODEX_HOME change alone alters fingerprint.
  assert.notEqual(
    computeBrokerEnvFingerprint(baseEnv, repo),
    computeBrokerEnvFingerprint({ ...baseEnv, CODEX_HOME: home2 }, repo)
  );

  // Independent CUSTOM_PROVIDER_KEY change alone alters fingerprint.
  assert.notEqual(
    computeBrokerEnvFingerprint(baseEnv, repo),
    computeBrokerEnvFingerprint({ ...baseEnv, CUSTOM_PROVIDER_KEY: "provider-secret-1" }, repo)
  );
  assert.notEqual(
    computeBrokerEnvFingerprint({ ...baseEnv, CUSTOM_PROVIDER_KEY: "provider-secret-1" }, repo),
    computeBrokerEnvFingerprint({ ...baseEnv, CUSTOM_PROVIDER_KEY: "provider-secret-2" }, repo)
  );

  // Custom env_key declared in config.toml alters fingerprint when its env value changes.
  fs.writeFileSync(path.join(home1, "config.toml"), 'env_key = "MY_BESPOKE_CRED"\n', "utf8");
  assert.notEqual(
    computeBrokerEnvFingerprint({ ...baseEnv, MY_BESPOKE_CRED: "alpha" }, repo),
    computeBrokerEnvFingerprint({ ...baseEnv, MY_BESPOKE_CRED: "beta" }, repo)
  );

  // Process-backed broker.json missing envFingerprint falls back to direct mode (incompatible).
  const session = await ensureBrokerSession(repo, {
    env: { ...baseEnv, CODEX_COMPANION_BROKER_IDLE_MS: "15000" },
    timeoutMs: 5000
  });
  assert.ok(session);
  const { envFingerprint: _omitted, ...legacySession } = session;
  saveBrokerSession(repo, legacySession);

  assert.equal(loadBrokerSession(repo, { env: baseEnv }), null);
  assert.equal(await ensureBrokerSession(repo, { env: baseEnv, timeoutMs: 5000 }), null);
  assert.equal(isPidAlive(session.pid), true, "Legacy broker should not be clobbered on direct fallback");

  await sendBrokerShutdown(session.endpoint, { token: session.token });
  await waitFor(() => !isPidAlive(session.pid), { timeoutMs: 5000 });
});

test("R2-M5: direct serve without token defaults to authenticated:false (auto-token) and caps cumulative queue bytes", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "r2-m5-slow" } });
  } else if (msg.method === "account/read") {
    setTimeout(() => {
      send({ id: msg.id, result: { account: { type: "chatgpt", email: "a@b.c", planType: "plus" }, requiresOpenaiAuth: true } });
    }, 300);
  }
});
`
  );

  const sessionDir = createBrokerSessionDir("cxc-r2m5-");
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");

  // Spawn WITHOUT CODEX_COMPANION_BROKER_TOKEN and WITHOUT --allow-unauthenticated.
  const broker = spawn(
    process.execPath,
    [BROKER_SCRIPT, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", pidFile, "--session-dir", sessionDir],
    {
      cwd: repo,
      env: {
        ...buildEnv(binDir),
        CODEX_COMPANION_BROKER_IDLE_MS: "15000",
        CODEX_COMPANION_BROKER_MAX_FRAME_BYTES: "256",
        CODEX_COMPANION_BROKER_MAX_QUEUE_BYTES: "400"
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  t.after(async () => {
    await sendBrokerShutdown(endpoint).catch(() => {});
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
    }
  });

  assert.equal(await waitForBrokerEndpoint(endpoint, 5000), true);
  const autoTokenPath = path.join(sessionDir, "broker.token");
  assert.equal(fs.existsSync(autoTokenPath), true, "Direct serve should auto-generate broker.token");
  const autoToken = fs.readFileSync(autoTokenPath, "utf8").trim();
  assert.ok(autoToken.length >= 32);

  // Unauthenticated broker/shutdown must be rejected (-32003).
  const unauthShutdown = await connectRawJsonSocket(endpoint);
  unauthShutdown.sendJson({ id: 1, method: "broker/shutdown", params: {} });
  const shutdownResp = await unauthShutdown.nextMessage();
  assert.equal(shutdownResp.error?.code, -32003);
  await unauthShutdown.closePromise;
  assert.equal(broker.exitCode, null);

  // Unauthenticated initialize must be rejected (-32003).
  const unauthInit = await connectRawJsonSocket(endpoint);
  unauthInit.sendJson({ id: 1, method: "initialize", params: {} });
  const initResp = await unauthInit.nextMessage();
  assert.equal(initResp.error?.code, -32003);
  await unauthInit.closePromise;
  assert.equal(broker.exitCode, null);

  // Queue byte cap: authenticate, send slow account/read, then flood small frames > 400 bytes total.
  const floodConn = await connectRawJsonSocket(endpoint);
  floodConn.sendJson({ id: 1, method: "broker/auth", params: { token: autoToken } });
  assert.equal((await floodConn.nextMessage()).result?.authenticated, true);
  floodConn.sendJson({ id: 2, method: "initialize", params: {} });
  await floodConn.nextMessage();

  const slowReq = JSON.stringify({ id: 3, method: "account/read", params: { refreshToken: false } }) + "\n";
  const filler = JSON.stringify({ id: 99, method: "account/read", params: { pad: "a".repeat(80) } }) + "\n";
  floodConn.sendRaw(slowReq + filler.repeat(8));

  let sawQueueError = false;
  while (true) {
    try {
      const msg = await floodConn.nextMessage(2000);
      if (msg.error?.code === -32600 && /input queue exceeds maximum size/i.test(msg.error?.message ?? "")) {
        sawQueueError = true;
        break;
      }
    } catch {
      break;
    }
  }
  await floodConn.closePromise;
  assert.equal(sawQueueError, true, "Expected -32600 input queue cap error");
  assert.equal(broker.exitCode, null, "Broker must stay alive after closing flooding socket");

  // Clean authenticated shutdown using auto-generated broker.token.
  await sendBrokerShutdown(endpoint);
  await waitFor(() => broker.exitCode === 0, { timeoutMs: 5000 });
});

test("M8 tail: findLatestTaskThread skips historical stop-gate threads from thread/list", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installCustomFakeCodex(
    binDir,
    `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "m8-thread-list" } });
  } else if (msg.method === "thread/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: "thr_old_stop_gate",
            name: "Codex Companion Task: Run a stop-gate review of the previous Antigravity turn...",
            preview: "Run a stop-gate review of the previous Antigravity turn.",
            cwd: msg.params.cwd
          },
          {
            id: "thr_real_task",
            name: "Codex Companion Task: fix flaky checkout test",
            preview: "fix flaky checkout test",
            cwd: msg.params.cwd
          }
        ],
        nextCursor: null
      }
    });
  }
});
`
  );

  const env = buildEnv(binDir);
  const found = await findLatestTaskThread(repo, { env });
  assert.equal(found?.id, "thr_real_task");

  const session = loadBrokerSession(repo, { env });
  if (session?.endpoint) {
    await sendBrokerShutdown(session.endpoint);
  }
});

test("R2-H5: detached runAppServerReview completes cleanly over shared broker without dropping same-chunk notifications", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello detached\n");

  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_BROKER_IDLE_MS: "15000"
  };

  // Start the shared broker first so the detached review goes over BrokerCodexAppServerClient.
  const session = await ensureBrokerSession(repo, { env, timeoutMs: 5000 });
  assert.ok(session, "Shared broker should start");

  try {
    const result = await runAppServerReview(repo, {
      target: { type: "uncommittedChanges" },
      delivery: "detached",
      env
    });
    assert.equal(result.status, 0);
    assert.notEqual(result.threadId, result.sourceThreadId);
    assert.match(result.reviewText, /Reviewed uncommitted changes/i);
  } finally {
    await sendBrokerShutdown(session.endpoint, { token: session.token });
    await waitFor(() => !isPidAlive(session.pid), { timeoutMs: 5000 });
  }
});

test("R2-H4: validatePrivateDirectory rejects dangling symlink stateDir via lstatSync-first", (t) => {
  const repo = makeTempDir();
  const stateDir = resolveStateDir(repo);
  fs.mkdirSync(path.dirname(stateDir), { recursive: true });
  const danglingTarget = path.join(makeTempDir(), "does-not-exist-target");
  try {
    fs.symlinkSync(danglingTarget, stateDir, "dir");
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip("Symlink creation requires elevated privileges on this Windows host.");
      return;
    }
    throw error;
  }
  t.after(() => {
    try {
      fs.unlinkSync(stateDir);
    } catch {
      // Ignore cleanup errors.
    }
  });

  assert.equal(loadBrokerSession(repo), null);
  assert.throws(() => saveBrokerSession(repo, { endpoint: "unix:/tmp/x.sock" }), /symlink/i);
});
