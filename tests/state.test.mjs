import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  claimQueuedJob,
  loadState,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  resolveStateFile,
  saveState,
  updateState,
  upsertJob,
  withStateLock,
  writeJobFile
} from "../scripts/lib/state.mjs";

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses CODEX_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CODEX_PLUGIN_DATA;
  process.env.CODEX_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CODEX_PLUGIN_DATA;
    } else {
      process.env.CODEX_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const prunedLogFile = resolveJobLogFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

test("withStateLock never steals an aged lock owned by a live holder", async (t) => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, ".state.lock");

  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: workspace,
    stdio: "ignore"
  });
  t.after(() => {
    try {
      holder.kill("SIGTERM");
    } catch {
      // Ignore exited holder.
    }
  });

  const holderToken = `${holder.pid}-old-live-token`;
  const oldTimeSec = (Date.now() - 60_000) / 1000;
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: holder.pid, token: holderToken, createdAt: Date.now() - 60_000 })}\n`,
    "utf8"
  );
  fs.utimesSync(lockPath, oldTimeSec, oldTimeSec);

  assert.throws(
    () => withStateLock(workspace, () => "stolen", { timeoutMs: 150 }),
    /Timed out waiting for state lock/
  );

  // Live holder's lock must remain intact with its original token.
  const preserved = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(preserved.pid, holder.pid);
  assert.equal(preserved.token, holderToken);
});

test("withStateLock release does not delete a successor lock with a different token", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const lockPath = path.join(stateDir, ".state.lock");

  withStateLock(workspace, () => {
    // Simulate a successor lock file written with another token.
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: process.pid, token: "successor-token", createdAt: Date.now() })}\n`,
      "utf8"
    );
  });

  assert.equal(fs.existsSync(lockPath), true, "Original holder must not unlink a lock owned by another token");
  const remaining = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  assert.equal(remaining.token, "successor-token");
  fs.unlinkSync(lockPath);
});

test("withStateLock safely serializes multiple concurrent reclaimers of a dead-PID stale lock", async () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, ".state.lock");

  // Spawn and await a short-lived child so we have a guaranteed-dead PID.
  const deadPid = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { cwd: workspace, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", () => resolve(child.pid));
  });

  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: deadPid, token: `${deadPid}-dead-token`, createdAt: Date.now() - 5_000 })}\n`,
    "utf8"
  );

  const stateModuleUrl = new URL("../scripts/lib/state.mjs", import.meta.url).href;
  const contenders = Array.from({ length: 4 }, (_, index) => {
    const jobId = `reclaim-job-${index}`;
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { upsertJob } from ${JSON.stringify(stateModuleUrl)}; upsertJob(${JSON.stringify(workspace)}, { id: ${JSON.stringify(jobId)}, status: "running", jobClass: "task" });`
        ],
        { cwd: workspace, stdio: "pipe" }
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("exit", (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Contender ${index} exited ${code}: ${stderr}`));
        }
      });
    });
  });

  await Promise.all(contenders);
  const state = loadState(workspace);
  assert.deepEqual(
    state.jobs.map((job) => job.id).sort(),
    ["reclaim-job-0", "reclaim-job-1", "reclaim-job-2", "reclaim-job-3"]
  );
  assert.equal(fs.existsSync(lockPath), false);
});

test("loadState validates state directory integrity without creating directories on read", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  assert.equal(fs.existsSync(stateDir), false);

  const emptyState = loadState(workspace);
  assert.deepEqual(emptyState.jobs, []);
  assert.equal(fs.existsSync(stateDir), false, "Read-only loadState must not create state directories");

  // A non-directory file planted at stateDir must be rejected on read.
  fs.mkdirSync(path.dirname(stateDir), { recursive: true });
  fs.writeFileSync(stateDir, "not-a-directory", "utf8");
  assert.throws(() => loadState(workspace), /Refusing to use non-directory or symlink state path/);
  fs.unlinkSync(stateDir);
});

test("loadState re-verifies corrupt state under lock and does not quarantine concurrently repaired state", async () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = resolveStateFile(workspace);
  fs.writeFileSync(stateFile, "{corrupt-transient", "utf8");

  const stateModuleUrl = new URL("../scripts/lib/state.mjs", import.meta.url).href;

  // Hold the state lock, wait briefly so a concurrent reader observes the corrupt file and waits for the lock,
  // then repair state.json before releasing the lock.
  const repairer = new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs";
         import { withStateLock, writeFileAtomic, resolveStateFile } from ${JSON.stringify(stateModuleUrl)};
         const ws = ${JSON.stringify(workspace)};
         withStateLock(ws, () => {
           const sab = new Int32Array(new SharedArrayBuffer(4));
           Atomics.wait(sab, 0, 0, 250);
           writeFileAtomic(resolveStateFile(ws), JSON.stringify({ version: 1, config: { stopReviewGate: true }, jobs: [{ id: "repaired-job", status: "completed" }] }) + "\\n");
         });`
      ],
      { cwd: workspace, stdio: "pipe" }
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`))));
  });

  // Give repairer a moment to acquire the lock, then run loadState concurrently.
  await new Promise((resolve) => setTimeout(resolve, 80));
  const loaded = loadState(workspace);
  await repairer;

  assert.equal(loaded.config.stopReviewGate, true);
  assert.equal(loaded.jobs[0]?.id, "repaired-job");
  const corruptBackups = fs.readdirSync(stateDir).filter((name) => name.startsWith("state.json.corrupt-"));
  assert.equal(corruptBackups.length, 0, "Repaired state.json must not be quarantined as corrupt");
});

test("claimQueuedJob commits index before stripping request and strips request cleanly", () => {
  const workspace = makeTempDir();
  const jobId = "task-claim-safe";
  const request = { cwd: workspace, prompt: "secret prompt payload" };

  writeJobFile(workspace, jobId, {
    id: jobId,
    status: "queued",
    jobClass: "task",
    request
  });
  upsertJob(workspace, {
    id: jobId,
    status: "queued",
    jobClass: "task"
  });

  const claim = claimQueuedJob(workspace, jobId, { expectedJobClass: "task" });
  assert.equal(claim.claimed, true);
  assert.deepEqual(claim.request, request);
  assert.equal(claim.job.status, "running");

  const stored = JSON.parse(fs.readFileSync(resolveJobFile(workspace, jobId), "utf8"));
  assert.equal(stored.status, "running");
  assert.equal(Object.prototype.hasOwnProperty.call(stored, "request"), false);
});

test("loadState safely migrates legacy tmpdir/codex-companion state once and rewrites job log paths", (t) => {
  const prevCodexData = process.env.CODEX_PLUGIN_DATA;
  const prevPluginData = process.env.PLUGIN_DATA;
  delete process.env.CODEX_PLUGIN_DATA;
  delete process.env.PLUGIN_DATA;

  const workspace = makeTempDir();
  const newStateDir = resolveStateDir(workspace);
  const workspaceDirName = path.basename(newStateDir);
  const legacyRoot = path.join(os.tmpdir(), "codex-companion");
  const legacyStateDir = path.join(legacyRoot, workspaceDirName);
  const legacyJobsDir = path.join(legacyStateDir, "jobs");

  t.after(() => {
    if (prevCodexData !== undefined) process.env.CODEX_PLUGIN_DATA = prevCodexData;
    if (prevPluginData !== undefined) process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(legacyStateDir, { recursive: true, force: true });
    fs.rmSync(newStateDir, { recursive: true, force: true });
  });

  fs.mkdirSync(legacyJobsDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(legacyRoot, 0o755);
      fs.chmodSync(legacyStateDir, 0o700);
      fs.chmodSync(legacyJobsDir, 0o700);
    } catch {
      // Ignore on virtual fs.
    }
  }

  const legacyLogPath = path.join(legacyJobsDir, "task-legacy-1.log");
  const legacyJobPath = path.join(legacyJobsDir, "task-legacy-1.json");
  fs.writeFileSync(legacyLogPath, "[2026-01-01T00:00:00.000Z] Legacy log line.\n", "utf8");
  fs.writeFileSync(
    legacyJobPath,
    JSON.stringify({ id: "task-legacy-1", status: "completed", logFile: legacyLogPath, rendered: "done" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(legacyStateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: true },
        jobs: [
          {
            id: "task-legacy-1",
            status: "completed",
            jobClass: "task",
            logFile: legacyLogPath,
            request: { secret: "should-be-stripped" },
            updatedAt: "2026-01-01T00:00:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const migrated = loadState(workspace);
  assert.equal(migrated.config.stopReviewGate, true);
  assert.equal(migrated.jobs.length, 1);
  assert.equal(migrated.jobs[0].id, "task-legacy-1");
  assert.equal(Object.prototype.hasOwnProperty.call(migrated.jobs[0], "request"), false);

  const expectedNewLog = path.join(newStateDir, "jobs", "task-legacy-1.log");
  const expectedNewJob = path.join(newStateDir, "jobs", "task-legacy-1.json");
  assert.equal(migrated.jobs[0].logFile, expectedNewLog);
  assert.equal(fs.existsSync(expectedNewLog), true);
  assert.match(fs.readFileSync(expectedNewLog, "utf8"), /Legacy log line/);
  assert.equal(JSON.parse(fs.readFileSync(expectedNewJob, "utf8")).logFile, expectedNewLog);
});

test("loadState refuses unsafe legacy state, warns once, and writes default state", (t) => {
  const prevCodexData = process.env.CODEX_PLUGIN_DATA;
  const prevPluginData = process.env.PLUGIN_DATA;
  delete process.env.CODEX_PLUGIN_DATA;
  delete process.env.PLUGIN_DATA;

  const workspace = makeTempDir();
  const newStateDir = resolveStateDir(workspace);
  const workspaceDirName = path.basename(newStateDir);
  const legacyRoot = path.join(os.tmpdir(), "codex-companion");
  const legacyStateDir = path.join(legacyRoot, workspaceDirName);

  t.after(() => {
    if (prevCodexData !== undefined) process.env.CODEX_PLUGIN_DATA = prevCodexData;
    if (prevPluginData !== undefined) process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(legacyStateDir, { recursive: true, force: true });
    fs.rmSync(newStateDir, { recursive: true, force: true });
  });

  // Plant an unsafe non-directory at legacyStateDir (fails type check on every platform).
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.writeFileSync(legacyStateDir, "not-a-directory", "utf8");

  const warnings = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    warnings.push(String(chunk));
    return true;
  };
  let state1;
  let state2;
  try {
    state1 = loadState(workspace);
    state2 = loadState(workspace);
  } finally {
    process.stderr.write = origWrite;
  }

  assert.equal(state1.config.stopReviewGate, false);
  assert.equal(state2.config.stopReviewGate, false);
  assert.equal(warnings.length, 1, `Expected exactly one migration warning, got: ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /--enable-review-gate/);
  assert.equal(fs.existsSync(path.join(newStateDir, "state.json")), true);
});
