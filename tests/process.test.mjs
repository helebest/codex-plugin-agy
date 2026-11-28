import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  binaryAvailable,
  getProcessInfo,
  isProcessAlive,
  resolveSpawnSpec,
  runCommand,
  runCommandChecked,
  terminateProcessTree,
  verifyProcessIdentity
} from "../scripts/lib/process.mjs";
import { makeTempDir } from "./helpers.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree falls back to direct kill when taskkill fails with access/token error", () => {
  let killedPid = null;
  const outcome = terminateProcessTree(5678, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 1,
        signal: null,
        stdout: "",
        stderr: "ERROR: The user name or password is incorrect.",
        error: null
      };
    },
    killImpl(pid) {
      killedPid = pid;
    }
  });

  assert.equal(killedPid, 5678);
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "kill");
});

test("resolveSpawnSpec and runCommand handle Windows .cmd paths and arguments containing spaces", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows .cmd quoting test only runs on win32.");
    return;
  }

  const root = makeTempDir();
  const spaceDir = path.join(root, "dir with spaces");
  fs.mkdirSync(spaceDir, { recursive: true });
  const cmdPath = path.join(spaceDir, "echo test.cmd");
  fs.writeFileSync(cmdPath, '@echo off\r\necho ARG1=%~1\r\necho ARG2=%~2\r\n', "utf8");

  const spec = resolveSpawnSpec(cmdPath, ["arg with spaces", "plain"]);
  assert.equal(spec.shell, false);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);

  const result = runCommand(cmdPath, ["arg with spaces", "plain"], { cwd: root });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ARG1=arg with spaces/);
  assert.match(result.stdout, /ARG2=plain/);
});

test("terminateProcessTree falls back to direct PID kill when POSIX process-group kill throws ESRCH", () => {
  const calls = [];
  const outcome = terminateProcessTree(4321, {
    platform: "linux",
    killImpl(pid, signal) {
      calls.push([pid, signal]);
      if (pid < 0) {
        const err = new Error("No such process group");
        err.code = "ESRCH";
        throw err;
      }
    }
  });

  assert.deepEqual(calls, [
    [-4321, "SIGTERM"],
    [4321, "SIGTERM"]
  ]);
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "process");
});

test("terminateProcessTree rejects non-positive PIDs without invoking kill", () => {
  for (const badPid of [0, -1, Number.NaN, 1.5]) {
    const outcome = terminateProcessTree(badPid, {
      platform: "linux",
      killImpl() {
        throw new Error("should not be called");
      }
    });
    assert.equal(outcome.attempted, false);
    assert.equal(outcome.delivered, false);
  }
});

test("verifyProcessIdentity distinguishes matched worker processes from reused PIDs", () => {
  const identity = {
    script: "codex-companion.mjs",
    subcommand: "task-worker",
    jobId: "task-abc123",
    mode: "worker"
  };

  const matched = verifyProcessIdentity(999, identity, {
    platform: "linux",
    isProcessAliveImpl: () => true,
    getCommandLineImpl: () => "node /plugin/scripts/codex-companion.mjs task-worker --cwd /repo --job-id task-abc123"
  });
  assert.equal(matched.alive, true);
  assert.equal(matched.verified, true);

  const mismatched = verifyProcessIdentity(999, identity, {
    platform: "linux",
    isProcessAliveImpl: () => true,
    getCommandLineImpl: () => "python3 unrelated-service.py"
  });
  assert.equal(mismatched.alive, true);
  assert.equal(mismatched.verified, false);
  assert.equal(mismatched.reason, "mismatch");
});

test("runCommand preserves null status on spawn error instead of coercing to 0", () => {
  const result = runCommand("definitely-nonexistent-codex-test-binary-xyz-99999", ["--version"]);
  assert.ok(result.error);
  assert.equal(result.status, null);
});

test("runCommand preserves null status on signal termination and runCommandChecked/binaryAvailable fail", (t) => {
  if (process.platform === "win32") {
    t.skip("Self-signal termination status semantics differ on win32.");
    return;
  }

  const result = runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
  assert.equal(result.status, null);
  assert.equal(result.signal, "SIGTERM");

  assert.throws(
    () => runCommandChecked(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]),
    /signal=SIGTERM/
  );

  const availability = binaryAvailable(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
  assert.equal(availability.available, false);
  assert.match(availability.detail, /SIGTERM/);
});

test("getProcessInfo captures Linux startTimeMs from /proc/<pid>/stat and /proc/stat", () => {
  const btimeSec = 1700000000;
  const startTicks = 12345; // 123.45s after boot at 100 Hz
  // Field 1=pid, 2=(comm with spaces and parens), 3..21 (19 fields), 22=starttime
  const fields3To21 = Array.from({ length: 19 }, (_, idx) => (idx === 0 ? "S" : String(idx))).join(" ");
  const procPidStat = `4242 (node (worker) 1) ${fields3To21} ${startTicks} 999 1000\n`;
  const procStat = `cpu  1 2 3 4\nbtime ${btimeSec}\nprocesses 1234\n`;

  const info = getProcessInfo(4242, {
    platform: "linux",
    fsImpl: {
      readFileSync(filePath) {
        if (filePath === "/proc/4242/cmdline") {
          return Buffer.from("node\0/plugin/scripts/codex-companion.mjs\0task\0");
        }
        if (filePath === "/proc/4242/comm") {
          return "node\n";
        }
        if (filePath === "/proc/4242/stat") {
          return procPidStat;
        }
        if (filePath === "/proc/stat") {
          return procStat;
        }
        throw new Error(`Unexpected path: ${filePath}`);
      }
    }
  });

  assert.equal(info.name, "node");
  assert.equal(info.commandLine, "node /plugin/scripts/codex-companion.mjs task");
  assert.equal(info.startTimeMs, btimeSec * 1000 + 123450);
});

test("verifyProcessIdentity requires start-time corroboration for foreground runs without jobId in argv", () => {
  const baseTime = 1700000123450;
  const identity = {
    script: "codex-companion.mjs",
    subcommand: "task",
    jobId: "task-fg-1",
    mode: "foreground",
    processName: "node",
    processStartTimeMs: baseTime
  };

  const withoutStartTime = verifyProcessIdentity(777, identity, {
    platform: "linux",
    isProcessAliveImpl: () => true,
    getProcessInfoImpl: () => ({
      name: "node",
      commandLine: "node /plugin/scripts/codex-companion.mjs task hello",
      startTimeMs: null
    })
  });
  assert.equal(withoutStartTime.verified, null);
  assert.equal(withoutStartTime.reason, "insufficient-identity");

  const withMatchingStartTime = verifyProcessIdentity(777, identity, {
    platform: "linux",
    isProcessAliveImpl: () => true,
    getProcessInfoImpl: () => ({
      name: "node",
      commandLine: "node /plugin/scripts/codex-companion.mjs task hello",
      startTimeMs: baseTime + 500
    })
  });
  assert.equal(withMatchingStartTime.verified, true);
  assert.equal(withMatchingStartTime.reason, "matched");

  const withDriftedStartTime = verifyProcessIdentity(777, identity, {
    platform: "linux",
    isProcessAliveImpl: () => true,
    getProcessInfoImpl: () => ({
      name: "node",
      commandLine: "node /plugin/scripts/codex-companion.mjs task hello",
      startTimeMs: baseTime + 60_000
    })
  });
  assert.equal(withDriftedStartTime.verified, false);
  assert.equal(withDriftedStartTime.reason, "mismatch");
});

test("runCommand enforces timeout option", () => {
  const result = runCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeout: 100 });
  assert.ok(result.error);
  assert.equal(result.error.code, "ETIMEDOUT");
});

test("getProcessInfo captures macOS/BSD startTimeMs and name via ps etimes", () => {
  const before = Date.now();
  const info = getProcessInfo(31337, {
    platform: "darwin",
    runCommandImpl(command, args) {
      assert.equal(command, "ps");
      assert.deepEqual(args, ["-p", "31337", "-o", "etimes=,comm=,command="]);
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "  45 /usr/local/bin/node /usr/local/bin/node /plugin/scripts/codex-companion.mjs task hello\n",
        stderr: "",
        error: null
      };
    }
  });
  const after = Date.now();

  assert.equal(info.name, "node");
  assert.equal(info.commandLine, "/usr/local/bin/node /plugin/scripts/codex-companion.mjs task hello");
  assert.ok(info.startTimeMs >= before - 46_000 && info.startTimeMs <= after - 44_000);
});

test("isProcessAlive treats Linux zombie processes as exited", () => {
  const zombieAlive = isProcessAlive(4242, {
    platform: "linux",
    killImpl() {},
    fsImpl: {
      readFileSync(filePath) {
        assert.equal(filePath, "/proc/4242/stat");
        return "4242 (node) Z 1 4242 4242 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n";
      }
    }
  });
  assert.equal(zombieAlive, false);

  const sleepingAlive = isProcessAlive(4242, {
    platform: "linux",
    killImpl() {},
    fsImpl: {
      readFileSync(filePath) {
        assert.equal(filePath, "/proc/4242/stat");
        return "4242 (node) S 1 4242 4242 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n";
      }
    }
  });
  assert.equal(sleepingAlive, true);
});
