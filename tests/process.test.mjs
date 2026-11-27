import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { resolveSpawnSpec, runCommand, terminateProcessTree } from "../scripts/lib/process.mjs";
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
