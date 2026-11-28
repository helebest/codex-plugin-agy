import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";

function resolveWindowsExecutable(command, env = process.env) {
  const pathEnv = env?.PATH ?? env?.Path ?? "";
  const searchDirs = pathEnv.split(path.delimiter).filter(Boolean);
  const hasExplicitExt = Boolean(path.extname(command));
  const rawExts = (env?.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  const exts = hasExplicitExt ? [""] : rawExts;

  if (path.isAbsolute(command) || command.includes("\\") || command.includes("/")) {
    for (const ext of exts) {
      const candidate = `${command}${ext}`;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  }

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }

  return null;
}

function formatCmdArgument(value) {
  const text = String(value ?? "");
  if (text.length === 0) {
    return '""';
  }
  if (!/[\s"&|<>^()%!]/.test(text)) {
    return text;
  }
  return `"${text.replace(/"/g, '\\"')}"`;
}

export function resolveSpawnSpec(command, args = [], options = {}) {
  if (options.shell !== undefined) {
    return {
      command,
      args,
      shell: options.shell,
      windowsVerbatimArguments: Boolean(options.windowsVerbatimArguments)
    };
  }

  if (process.platform !== "win32") {
    return {
      command,
      args,
      shell: false,
      windowsVerbatimArguments: false
    };
  }

  const resolved = resolveWindowsExecutable(command, options.env ?? process.env);
  if (!resolved) {
    return {
      command,
      args,
      shell: false,
      windowsVerbatimArguments: false
    };
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const formattedCommandLine = [resolved, ...args].map(formatCmdArgument).join(" ");
    return {
      command: options.env?.ComSpec ?? process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${formattedCommandLine}"`],
      shell: false,
      windowsVerbatimArguments: true
    };
  }

  return {
    command: resolved,
    args,
    shell: false,
    windowsVerbatimArguments: false
  };
}

export function runCommand(command, args = [], options = {}) {
  const spec = resolveSpawnSpec(command, args, options);
  const timeout = Number.isFinite(options.timeout) && options.timeout > 0 ? Math.floor(options.timeout) : undefined;
  const result = spawnSync(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    ...(timeout !== undefined ? { timeout } : {}),
    stdio: options.stdio ?? "pipe",
    shell: spec.shell,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments)
  });

  return {
    command,
    args,
    status: result.status ?? null,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.signal || result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.signal) {
    return { available: false, detail: `killed by ${result.signal}` };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function isLinuxZombieProcess(pid, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  try {
    const statRaw = fsImpl.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = statRaw.lastIndexOf(")");
    if (closeParen === -1) {
      return false;
    }
    const state = statRaw.slice(closeParen + 1).trim().split(/\s+/)[0];
    return state === "Z" || state === "X" || state === "x";
  } catch {
    return false;
  }
}

export function isProcessAlive(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const platform = options.platform ?? process.platform;
  let alive;
  try {
    killImpl(pid, 0);
    alive = true;
  } catch (error) {
    alive = error?.code !== "ESRCH";
  }
  if (!alive) {
    return false;
  }
  if (platform === "linux" && (options.fsImpl || !options.killImpl) && isLinuxZombieProcess(pid, options)) {
    return false;
  }
  return true;
}

function readLinuxProcessStartTimeMs(pid, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const clkTck = Number.isFinite(options.clkTck) && options.clkTck > 0 ? options.clkTck : 100;
  try {
    const statRaw = fsImpl.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = statRaw.lastIndexOf(")");
    if (closeParen === -1) {
      return null;
    }
    const fieldsAfterComm = statRaw.slice(closeParen + 1).trim().split(/\s+/);
    // Field 3 (state) is index 0; field 22 (starttime in clock ticks since boot) is index 19.
    const startTicks = Number(fieldsAfterComm[19]);
    if (!Number.isFinite(startTicks) || startTicks < 0) {
      return null;
    }
    const procStatRaw = fsImpl.readFileSync("/proc/stat", "utf8");
    const btimeMatch = /^btime\s+(\d+)/m.exec(procStatRaw);
    if (!btimeMatch) {
      return null;
    }
    const bootTimeSec = Number(btimeMatch[1]);
    if (!Number.isFinite(bootTimeSec) || bootTimeSec <= 0) {
      return null;
    }
    return bootTimeSec * 1000 + Math.round((startTicks / clkTck) * 1000);
  } catch {
    return null;
  }
}

export function getProcessInfo(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const fsImpl = options.fsImpl ?? fs;

  if (platform === "linux") {
    let commandLine = null;
    let name = null;
    try {
      const raw = fsImpl.readFileSync(`/proc/${pid}/cmdline`);
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8").replace(/\0+/g, " ").trim()
        : String(raw).replace(/\0+/g, " ").trim();
      commandLine = text || null;
    } catch {
      commandLine = null;
    }
    try {
      name = fsImpl.readFileSync(`/proc/${pid}/comm`, "utf8").trim() || null;
    } catch {
      name = null;
    }
    const startTimeMs = readLinuxProcessStartTimeMs(pid, options);
    return commandLine || name || startTimeMs !== null ? { name, commandLine, startTimeMs } : null;
  }

  if (platform === "win32") {
    const psScript = [
      `$p = Get-Process -Id ${pid} -ErrorAction Stop`,
      "$cmd = $null",
      `try { $cmd = (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop).CommandLine } catch {}`,
      "[PSCustomObject]@{ name = $p.ProcessName; startTime = $p.StartTime.ToUniversalTime().ToString('o'); commandLine = $cmd } | ConvertTo-Json -Compress"
    ].join("; ");
    const result = runCommandImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { cwd: options.cwd, env: options.env }
    );
    if (!result.error && !result.signal && result.status === 0) {
      const text = String(result.stdout ?? "").trim();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          const parsedTime = typeof parsed.startTime === "string" ? Date.parse(parsed.startTime) : Number.NaN;
          return {
            name: typeof parsed.name === "string" && parsed.name ? parsed.name : null,
            commandLine: typeof parsed.commandLine === "string" && parsed.commandLine.trim() ? parsed.commandLine.trim() : null,
            startTimeMs: Number.isFinite(parsedTime) ? parsedTime : null
          };
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  const withEtimes = runCommandImpl("ps", ["-p", String(pid), "-o", "etimes=,comm=,command="], {
    cwd: options.cwd,
    env: options.env
  });
  if (!withEtimes.error && !withEtimes.signal && withEtimes.status === 0) {
    const line = String(withEtimes.stdout ?? "").trim();
    const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (match) {
      const elapsedSec = Number(match[1]);
      return {
        name: path.basename(match[2]) || null,
        commandLine: match[3].trim() || null,
        startTimeMs: Number.isFinite(elapsedSec) ? Date.now() - elapsedSec * 1000 : null
      };
    }
  }

  const withStart = runCommandImpl("ps", ["-p", String(pid), "-o", "lstart=,command="], {
    cwd: options.cwd,
    env: options.env
  });
  if (!withStart.error && !withStart.signal && withStart.status === 0) {
    const line = String(withStart.stdout ?? "").trim();
    const match = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);
    if (match) {
      const parsedTime = Date.parse(match[1]);
      return {
        name: null,
        commandLine: match[2].trim() || null,
        startTimeMs: Number.isFinite(parsedTime) ? parsedTime : null
      };
    }
  }

  const result = runCommandImpl("ps", ["-p", String(pid), "-o", "command="], {
    cwd: options.cwd,
    env: options.env
  });
  if (!result.error && !result.signal && result.status === 0) {
    const text = String(result.stdout ?? "").trim();
    return text ? { name: null, commandLine: text, startTimeMs: null } : null;
  }
  return null;
}

export function getProcessCommandLine(pid, options = {}) {
  return getProcessInfo(pid, options)?.commandLine ?? null;
}

const START_TIME_TOLERANCE_MS = 10_000;

export function verifyProcessIdentity(pid, identity, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { alive: false, verified: false, reason: "invalid-pid", cmdline: null };
  }

  const checkAlive = options.isProcessAliveImpl ?? ((targetPid) => isProcessAlive(targetPid, options));
  if (!checkAlive(pid)) {
    return { alive: false, verified: false, reason: "not-running", cmdline: null };
  }

  if (!identity || typeof identity !== "object") {
    return { alive: true, verified: null, reason: "no-identity", cmdline: null };
  }

  let info;
  if (typeof options.getProcessInfoImpl === "function") {
    info = options.getProcessInfoImpl(pid);
  } else if (typeof options.getCommandLineImpl === "function") {
    const cmdline = options.getCommandLineImpl(pid);
    info = cmdline ? { name: null, commandLine: cmdline, startTimeMs: null } : null;
  } else {
    info = getProcessInfo(pid, options);
  }

  if (!info) {
    if (!checkAlive(pid)) {
      return { alive: false, verified: false, reason: "not-running", cmdline: null };
    }
    return { alive: true, verified: null, reason: "uninspectable", cmdline: null };
  }

  const platform = options.platform ?? process.platform;
  const cmdline = info.commandLine ?? null;

  // Check executable name when both recorded and live names are available.
  if (typeof identity.processName === "string" && identity.processName && info.name) {
    const expectedName = identity.processName.replace(/\.exe$/i, "").toLowerCase();
    const actualName = info.name.replace(/\.exe$/i, "").toLowerCase();
    if (expectedName !== actualName) {
      return { alive: true, verified: false, reason: "mismatch", cmdline };
    }
  }

  const hasStartTimeMatch =
    Number.isFinite(identity.processStartTimeMs) && Number.isFinite(info.startTimeMs);

  // Check process start time when both recorded and live start times are available.
  if (hasStartTimeMatch) {
    const driftMs = Math.abs(info.startTimeMs - identity.processStartTimeMs);
    if (driftMs > START_TIME_TOLERANCE_MS) {
      return { alive: true, verified: false, reason: "mismatch", cmdline };
    }
  }

  if (cmdline) {
    const haystack = platform === "win32" ? cmdline.toLowerCase() : cmdline;
    const expectedTokens = [];
    if (typeof identity.script === "string" && identity.script) {
      expectedTokens.push(identity.script);
    }
    if (typeof identity.subcommand === "string" && identity.subcommand) {
      expectedTokens.push(identity.subcommand);
    }
    const requiresJobIdInCmdline =
      (identity.mode === "worker" || Boolean(identity.cmdlineHasJobId)) &&
      typeof identity.jobId === "string" &&
      Boolean(identity.jobId);
    if (requiresJobIdInCmdline) {
      expectedTokens.push(identity.jobId);
    }

    if (expectedTokens.length > 0) {
      const matched = expectedTokens.every((token) =>
        haystack.includes(platform === "win32" ? token.toLowerCase() : token)
      );
      if (!matched) {
        return { alive: true, verified: false, reason: "mismatch", cmdline };
      }
      // Foreground runs without jobId in argv require start-time corroboration to prevent PID reuse collisions.
      if (identity.mode === "foreground" && !requiresJobIdInCmdline && !hasStartTimeMatch) {
        return { alive: true, verified: null, reason: "insufficient-identity", cmdline };
      }
      return {
        alive: true,
        verified: true,
        reason: "matched",
        cmdline
      };
    }
  }

  // When commandLine isn't readable (e.g. sandboxed Windows where CIM/WMI is blocked),
  // a matching processName + matching startTimeMs still verifies identity.
  if (hasStartTimeMatch && typeof identity.processName === "string" && identity.processName && info.name) {
    return { alive: true, verified: true, reason: "matched-start-time", cmdline };
  }

  return { alive: true, verified: null, reason: "uninspectable", cmdline };
}

export async function waitForProcessExit(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return true;
  }
  const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 2_000));
  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs ?? 50));
  const checkAlive = options.isProcessAliveImpl ?? ((targetPid) => isProcessAlive(targetPid, options));
  if (!checkAlive(pid)) {
    return true;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))));
    if (!checkAlive(pid)) {
      return true;
    }
  }
  return !checkAlive(pid);
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && !result.signal && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && !result.signal && looksLikeMissingProcessMessage(combinedOutput)) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT" || !result.error) {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        if (result.error) {
          throw error;
        }
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    try {
      killImpl(pid, "SIGTERM");
      return { attempted: true, delivered: true, method: "process" };
    } catch (innerError) {
      if (innerError?.code === "ESRCH") {
        return {
          attempted: true,
          delivered: false,
          method: error?.code === "ESRCH" ? "process" : "process"
        };
      }
      throw innerError;
    }
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
