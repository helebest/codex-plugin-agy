import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_CONTEXT_BYTES = 256 * 1024;
const MAX_OMITTED_UNTRACKED_LIST_ITEMS = 50;

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", args, { cwd, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", args, { cwd, ...options, shell: false });
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function normalizeMaxContextBytes(value, fallback = DEFAULT_MAX_CONTEXT_BYTES) {
  if (value === undefined || value === null) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseNulDelimitedPaths(output) {
  if (!output) {
    return [];
  }
  return output.split("\0").filter((entry) => entry.length > 0);
}

function stripTrailingLineEndings(text) {
  return text.replace(/(?:\r?\n)+$/, "");
}

function formatDisplayPath(filePath) {
  if (/^\s|\s$|[\r\n\t\x00-\x1f\x7f]/.test(filePath)) {
    return JSON.stringify(filePath);
  }
  return filePath;
}

function resolveCanonicalPath(targetPath, fsImpl = fs) {
  const realpath = fsImpl.realpathSync?.native ?? fsImpl.realpathSync;
  const resolved = realpath(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInsideRoot(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel !== "" && !/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel);
}

function verifyCommitRef(cwd, ref) {
  const result = git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (result.error || result.status !== 0) {
    return null;
  }
  const commit = result.stdout.trim();
  return commit || null;
}

function measureGitOutputBytes(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef, resolvedBaseRef = baseRef) {
  const baseCommit = gitChecked(cwd, ["rev-parse", "--verify", `${resolvedBaseRef}^{commit}`]).stdout.trim();
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseCommit]).stdout.trim();
  return {
    baseCommit,
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseCommit}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return stripTrailingLineEndings(result.stdout);
}

export function getRepoRoot(cwd) {
  return stripTrailingLineEndings(gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout);
}

function detectDefaultBranchRef(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (!symbolic.error && symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/") && verifyCommitRef(cwd, remoteHead)) {
      return {
        baseRef: `origin/${remoteHead.slice("refs/remotes/origin/".length)}`,
        resolvedRef: remoteHead
      };
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const remoteRef = `refs/remotes/origin/${candidate}`;
    if (verifyCommitRef(cwd, remoteRef)) {
      return {
        baseRef: `origin/${candidate}`,
        resolvedRef: remoteRef
      };
    }
    const localRef = `refs/heads/${candidate}`;
    if (verifyCommitRef(cwd, localRef)) {
      return {
        baseRef: candidate,
        resolvedRef: localRef
      };
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function detectDefaultBranch(cwd) {
  return detectDefaultBranchRef(cwd).baseRef;
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = parseNulDelimitedPaths(gitChecked(cwd, ["diff", "--cached", "--name-only", "-z"]).stdout);
  const unstaged = parseNulDelimitedPaths(gitChecked(cwd, ["diff", "--name-only", "-z"]).stdout);
  const untracked = parseNulDelimitedPaths(
    gitChecked(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout
  );

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detected = detectDefaultBranchRef(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detected.baseRef}`,
      baseRef: detected.baseRef,
      resolvedBaseRef: detected.resolvedRef,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detected = detectDefaultBranchRef(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detected.baseRef}`,
    baseRef: detected.baseRef,
    resolvedBaseRef: detected.resolvedRef,
    explicit: false
  };
}

function formatSection(title, body) {
  const normalizedBody = body.trim() ? body.replace(/^\r?\n+/, "").trimEnd() : "(none)";
  return [`## ${title}`, "", normalizedBody, ""].join("\n");
}

function truncateUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0 || !text) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // Avoid leaving an unpaired high surrogate at the end.
  if (low > 0) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1;
    }
  }
  return text.slice(0, low);
}

function truncateLinesToBudget(text, maxBytes, itemLabel) {
  const normalized = text.replace(/^\r?\n+/, "").trimEnd();
  if (!normalized || maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) {
    return normalized;
  }

  const lines = normalized.split(/\r?\n/);
  const kept = [];
  let usedBytes = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const remainingAfter = lines.length - i;
    const footer = `... (+${remainingAfter} more ${itemLabel} omitted due to context budget)`;
    const footerBytes = Buffer.byteLength(footer, "utf8") + (kept.length > 0 ? 1 : 0);
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    const nextFooter = `... (+${remainingAfter - 1} more ${itemLabel} omitted due to context budget)`;
    const nextFooterBytes = remainingAfter > 1 ? Buffer.byteLength(nextFooter, "utf8") + 1 : 0;

    if (usedBytes + lineBytes + nextFooterBytes > maxBytes) {
      if (kept.length === 0 && footerBytes > maxBytes) {
        const allOmitted = `... (+${lines.length} ${itemLabel} omitted due to context budget)`;
        if (Buffer.byteLength(allOmitted, "utf8") <= maxBytes) {
          return allOmitted;
        }
        const shortFooter = `... (+${lines.length} omitted)`;
        if (Buffer.byteLength(shortFooter, "utf8") <= maxBytes) {
          return shortFooter;
        }
        return truncateUtf8Bytes(shortFooter, maxBytes);
      }
      if (usedBytes + footerBytes <= maxBytes) {
        kept.push(footer);
      }
      return kept.join("\n");
    }
    kept.push(line);
    usedBytes += lineBytes;
  }

  return kept.join("\n");
}

export function formatUntrackedFile(cwd, relativePath, options = {}) {
  const normalizedOptions =
    typeof options === "string" || options === null ? { repoRootReal: options } : options;
  const fsImpl = normalizedOptions.fsImpl ?? fs;
  const platform = normalizedOptions.platform ?? process.platform;
  const displayPath = formatDisplayPath(relativePath);
  const resolvedRoot = path.resolve(cwd);
  // Strip only real platform directory separators before lstat so POSIX filenames ending in '\' are preserved.
  const normalizedRelative =
    platform === "win32" ? relativePath.replace(/[\\/]+$/, "") : relativePath.replace(/\/+$/, "");
  const absolutePath = path.resolve(resolvedRoot, normalizedRelative);

  if (!normalizedRelative || !isPathInsideRoot(resolvedRoot, absolutePath)) {
    return `### ${displayPath}\n(skipped: path outside repository)`;
  }

  let lstat;
  try {
    lstat = fsImpl.lstatSync(absolutePath);
  } catch {
    return `### ${displayPath}\n(skipped: unreadable file)`;
  }

  if (lstat.isSymbolicLink()) {
    return `### ${displayPath}\n(skipped: symlink)`;
  }
  if (lstat.isDirectory()) {
    return `### ${displayPath}\n(skipped: directory)`;
  }
  if (!lstat.isFile()) {
    return `### ${displayPath}\n(skipped: non-regular file)`;
  }

  let canonicalRoot = normalizedOptions.repoRootReal ?? null;
  if (!canonicalRoot) {
    try {
      canonicalRoot = resolveCanonicalPath(resolvedRoot, fsImpl);
    } catch {
      canonicalRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
    }
  }

  let canonicalPath;
  try {
    canonicalPath = resolveCanonicalPath(absolutePath, fsImpl);
  } catch {
    return `### ${displayPath}\n(skipped: unreadable file)`;
  }

  if (!isPathInsideRoot(canonicalRoot, canonicalPath)) {
    return `### ${displayPath}\n(skipped: path outside repository)`;
  }

  if (lstat.size > MAX_UNTRACKED_BYTES) {
    return `### ${displayPath}\n(skipped: ${lstat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
  }

  let fd = null;
  let buffer;
  try {
    const constants = fsImpl.constants ?? fs.constants;
    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = fsImpl.openSync(absolutePath, openFlags);
    const fdStat = fsImpl.fstatSync(fd);
    if (!fdStat.isFile()) {
      return `### ${displayPath}\n(skipped: non-regular file)`;
    }
    if (lstat.ino && fdStat.ino && (fdStat.dev !== lstat.dev || fdStat.ino !== lstat.ino)) {
      return `### ${displayPath}\n(skipped: file changed during read)`;
    }
    if (fdStat.size > MAX_UNTRACKED_BYTES) {
      return `### ${displayPath}\n(skipped: ${fdStat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
    }

    const scratch = Buffer.allocUnsafe(MAX_UNTRACKED_BYTES + 1);
    let totalRead = 0;
    while (totalRead < scratch.length) {
      const bytesRead = fsImpl.readSync(fd, scratch, totalRead, scratch.length - totalRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }
    if (totalRead > MAX_UNTRACKED_BYTES) {
      return `### ${displayPath}\n(skipped: ${totalRead} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
    }
    buffer = scratch.subarray(0, totalRead);
  } catch (error) {
    if (error && /** @type {NodeJS.ErrnoException} */ (error).code === "ELOOP") {
      return `### ${displayPath}\n(skipped: symlink)`;
    }
    return `### ${displayPath}\n(skipped: unreadable file)`;
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (!isProbablyText(buffer)) {
    return `### ${displayPath}\n(skipped: binary file)`;
  }

  return [`### ${displayPath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

function buildOmittedUntrackedSummary(omittedSample, omittedCount, totalBudgetBytes, maxSummaryBytes) {
  if (omittedCount <= 0 || maxSummaryBytes <= 0) {
    return "";
  }

  const header = `(omitted ${omittedCount} untracked file(s) due to ${totalBudgetBytes} byte context budget; inspect them with read-only commands)`;
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (headerBytes > maxSummaryBytes) {
    const compact = `(omitted ${omittedCount} untracked file(s) due to ${totalBudgetBytes}B budget)`;
    if (Buffer.byteLength(compact, "utf8") <= maxSummaryBytes) {
      return compact;
    }
    return truncateUtf8Bytes(compact, maxSummaryBytes);
  }

  const listHeading = "Omitted untracked files:";
  const baseWithHeadingBytes = Buffer.byteLength(`${header}\n${listHeading}`, "utf8");
  if (maxSummaryBytes <= baseWithHeadingBytes + 4) {
    return header;
  }

  const lines = [header, listHeading];
  let usedBytes = baseWithHeadingBytes;
  const maxListed = Math.min(omittedSample.length, MAX_OMITTED_UNTRACKED_LIST_ITEMS);
  let listedCount = 0;

  for (let i = 0; i < maxListed; i += 1) {
    const itemLine = `- ${formatDisplayPath(omittedSample[i])}`;
    const itemBytes = Buffer.byteLength(itemLine, "utf8") + 1;
    const remainingIfAdded = omittedCount - (listedCount + 1);
    const footerIfAdded =
      remainingIfAdded > 0 ? `\n... (+${remainingIfAdded} more omitted untracked file(s))` : "";
    const footerBytes = footerIfAdded ? Buffer.byteLength(footerIfAdded, "utf8") : 0;
    if (usedBytes + itemBytes + footerBytes > maxSummaryBytes) {
      break;
    }
    lines.push(itemLine);
    usedBytes += itemBytes;
    listedCount += 1;
  }

  if (listedCount === 0) {
    return header;
  }

  const remainingOmitted = omittedCount - listedCount;
  if (remainingOmitted > 0) {
    lines.push(`... (+${remainingOmitted} more omitted untracked file(s))`);
  }

  return lines.join("\n");
}

export function formatUntrackedFilesWithBudget(cwd, untrackedFiles, budgetBytes, totalBudgetBytes, repoRootReal) {
  if (untrackedFiles.length === 0 || budgetBytes <= 0) {
    return {
      body: "",
      omittedCount: untrackedFiles.length
    };
  }

  const entries = [];
  let omittedCount = 0;
  let omittedSample = [];
  let usedBytes = 0;
  const summaryReserve = Math.min(512, Math.floor(Math.max(0, budgetBytes) / 4));

  for (let i = 0; i < untrackedFiles.length; i += 1) {
    const file = untrackedFiles[i];
    if (budgetBytes - usedBytes <= 0) {
      omittedCount = untrackedFiles.length - i;
      omittedSample = untrackedFiles.slice(i, i + MAX_OMITTED_UNTRACKED_LIST_ITEMS);
      break;
    }

    const formatted = formatUntrackedFile(cwd, file, repoRootReal);
    const separatorBytes = entries.length > 0 ? 2 : 0;
    const entryBytes = Buffer.byteLength(formatted, "utf8") + separatorBytes;
    const hasMoreFiles = i + 1 < untrackedFiles.length;
    const effectiveLimit = hasMoreFiles ? Math.max(0, budgetBytes - summaryReserve) : budgetBytes;

    if (usedBytes + entryBytes > effectiveLimit) {
      omittedCount = untrackedFiles.length - i;
      omittedSample = untrackedFiles.slice(i, i + MAX_OMITTED_UNTRACKED_LIST_ITEMS);
      break;
    }

    entries.push(formatted);
    usedBytes += entryBytes;
  }

  if (omittedCount > 0) {
    const separatorBytes = entries.length > 0 ? 2 : 0;
    const summaryBudget = Math.min(4096, Math.max(0, budgetBytes - usedBytes - separatorBytes));
    const summary = buildOmittedUntrackedSummary(omittedSample, omittedCount, totalBudgetBytes, summaryBudget);
    if (summary) {
      entries.push(summary);
    }
  }

  return {
    body: entries.join("\n\n"),
    omittedCount
  };
}

export function readBoundedGitStatus(cwd, statusBudgetBytes, options = {}) {
  if (statusBudgetBytes <= 0) {
    return "";
  }
  const gitImpl = options.gitImpl ?? git;
  const maxBuffer = Math.max(1024 * 1024, statusBudgetBytes * 2);
  const result = gitImpl(cwd, ["-c", "core.quotepath=false", "status", "--short", "--untracked-files=all"], {
    maxBuffer
  });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    const note = "(untracked files omitted from status due to context budget)";
    const fallback = gitImpl(cwd, ["-c", "core.quotepath=false", "status", "--short", "--untracked-files=no"], {
      maxBuffer
    });
    if (fallback.error && /** @type {NodeJS.ErrnoException} */ (fallback.error).code === "ENOBUFS") {
      return truncateUtf8Bytes("(git status exceeded buffer; inspect with git status)", statusBudgetBytes);
    }
    if (fallback.error) {
      throw fallback.error;
    }
    if (fallback.status !== 0) {
      throw new Error(formatCommandFailure(fallback));
    }
    const combined = [fallback.stdout.trimEnd(), note].filter(Boolean).join("\n");
    return truncateLinesToBudget(combined, statusBudgetBytes, "status line(s)");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return truncateLinesToBudget(result.stdout, statusBudgetBytes, "status line(s)");
}

function sectionHeaderBytes(title) {
  return Buffer.byteLength(`## ${title}\n\n\n`, "utf8");
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const maxContextBytes = normalizeMaxContextBytes(options.maxContextBytes);
  const enforceStrictBudget =
    options.strictMaxContextBytes ?? (options.maxContextBytes !== undefined && options.maxContextBytes !== null);
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let repoRootReal;
  try {
    repoRootReal = resolveCanonicalPath(cwd);
  } catch {
    const resolved = path.resolve(cwd);
    repoRootReal = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  if (includeDiff) {
    const statusBudget = Math.floor(maxContextBytes * 0.25);
    const status = readBoundedGitStatus(cwd, statusBudget);
    const stagedDiff = gitChecked(cwd, ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const unstagedDiff = gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const baseParts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff)
    ];

    const untrackedOverhead = sectionHeaderBytes("Untracked Files") + 1;
    const usedBytes = Buffer.byteLength(baseParts.join("\n"), "utf8") + untrackedOverhead;
    const untrackedBudget = Math.max(0, maxContextBytes - usedBytes);
    const { body: untrackedBody } = formatUntrackedFilesWithBudget(
      cwd,
      state.untracked,
      untrackedBudget,
      maxContextBytes,
      repoRootReal
    );

    const parts = [...baseParts, formatSection("Untracked Files", untrackedBody)];
    const rawContent = parts.join("\n");
    return {
      mode: "working-tree",
      summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
      content: enforceStrictBudget ? truncateUtf8Bytes(rawContent, maxContextBytes) : rawContent,
      changedFiles
    };
  }

  const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout.trim();
  const unstagedStat = gitChecked(cwd, ["diff", "--shortstat"]).stdout.trim();
  const hasUntracked = state.untracked.length > 0;
  const compactMode = maxContextBytes < 512;

  const includeStagedStat = !compactMode || Boolean(stagedStat);
  const includeUnstagedStat = !compactMode || Boolean(unstagedStat);
  const includeUntracked = !compactMode || hasUntracked;

  const activeTitles = [
    "Git Status",
    ...(includeStagedStat ? ["Staged Diff Stat"] : []),
    ...(includeUnstagedStat ? ["Unstaged Diff Stat"] : []),
    "Changed Files",
    ...(includeUntracked ? ["Untracked Files"] : [])
  ];
  const totalOverheadBytes =
    activeTitles.reduce((sum, title) => sum + sectionHeaderBytes(title), 0) + Math.max(0, activeTitles.length - 1);
  const availableBodyBytes = Math.max(0, maxContextBytes - totalOverheadBytes);

  const statOverheadFallback = (value) => (value ? Buffer.byteLength(value, "utf8") : Buffer.byteLength("(none)", "utf8"));
  let remainingBodyBytes = availableBodyBytes;

  const statusShare = hasUntracked ? 0.25 : 0.35;
  const statusBudget = Math.floor(availableBodyBytes * statusShare);
  const status = readBoundedGitStatus(cwd, statusBudget);
  remainingBodyBytes = Math.max(0, remainingBodyBytes - statOverheadFallback(status));

  let boundedStagedStat = stagedStat;
  if (includeStagedStat) {
    const cap = Math.min(remainingBodyBytes, Math.floor(availableBodyBytes * 0.2));
    boundedStagedStat = stagedStat ? truncateLinesToBudget(stagedStat, cap, "stat line(s)") : "";
    remainingBodyBytes = Math.max(0, remainingBodyBytes - statOverheadFallback(boundedStagedStat));
  }

  let boundedUnstagedStat = unstagedStat;
  if (includeUnstagedStat) {
    const cap = Math.min(remainingBodyBytes, Math.floor(availableBodyBytes * 0.25));
    boundedUnstagedStat = unstagedStat ? truncateLinesToBudget(unstagedStat, cap, "stat line(s)") : "";
    remainingBodyBytes = Math.max(0, remainingBodyBytes - statOverheadFallback(boundedUnstagedStat));
  }

  const changedFilesBudget = hasUntracked
    ? Math.min(remainingBodyBytes, Math.floor(availableBodyBytes * 0.4))
    : remainingBodyBytes;
  const changedFilesBody = truncateLinesToBudget(
    changedFiles.map(formatDisplayPath).join("\n"),
    changedFilesBudget,
    "changed file(s)"
  );

  const baseParts = [
    formatSection("Git Status", status),
    ...(includeStagedStat ? [formatSection("Staged Diff Stat", boundedStagedStat)] : []),
    ...(includeUnstagedStat ? [formatSection("Unstaged Diff Stat", boundedUnstagedStat)] : []),
    formatSection("Changed Files", changedFilesBody)
  ];

  let parts = baseParts;
  if (includeUntracked) {
    const untrackedOverhead = sectionHeaderBytes("Untracked Files") + 1;
    const usedBytes = Buffer.byteLength(baseParts.join("\n"), "utf8") + untrackedOverhead;
    const untrackedBudget = Math.max(0, maxContextBytes - usedBytes);
    const { body: untrackedBody } = formatUntrackedFilesWithBudget(
      cwd,
      state.untracked,
      untrackedBudget,
      maxContextBytes,
      repoRootReal
    );
    parts = [...baseParts, formatSection("Untracked Files", untrackedBody)];
  }

  const content = truncateUtf8Bytes(parts.join("\n"), maxContextBytes);
  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content,
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const maxContextBytes = normalizeMaxContextBytes(options.maxContextBytes);
  const enforceStrictBudget =
    options.strictMaxContextBytes ?? (options.maxContextBytes !== undefined && options.maxContextBytes !== null);
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef, options.resolvedBaseRef ?? baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles =
    options.changedFiles ??
    parseNulDelimitedPaths(gitChecked(cwd, ["diff", "--name-only", "-z", comparison.commitRange]).stdout);
  const rawLogOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", comparison.commitRange]).stdout;
  const rawDiffStat = gitChecked(cwd, ["-c", "core.quotepath=false", "diff", "--stat", comparison.commitRange]).stdout;

  if (includeDiff) {
    const logBudget = Math.floor(maxContextBytes * 0.25);
    const diffStatBudget = Math.floor(maxContextBytes * 0.25);
    const logOutput = truncateLinesToBudget(rawLogOutput, logBudget, "commit(s)");
    const diffStat = truncateLinesToBudget(rawDiffStat, diffStatBudget, "diff stat line(s)");
    const rawContent = [
      formatSection("Commit Log", logOutput),
      formatSection("Diff Stat", diffStat),
      formatSection(
        "Branch Diff",
        gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange]).stdout
      )
    ].join("\n");
    return {
      mode: "branch",
      summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
      content: enforceStrictBudget ? truncateUtf8Bytes(rawContent, maxContextBytes) : rawContent,
      changedFiles,
      comparison
    };
  }

  const activeTitles = ["Commit Log", "Diff Stat", "Changed Files"];
  const totalOverheadBytes =
    activeTitles.reduce((sum, title) => sum + sectionHeaderBytes(title), 0) + Math.max(0, activeTitles.length - 1);
  const availableBodyBytes = Math.max(0, maxContextBytes - totalOverheadBytes);
  const logBudget = Math.floor(availableBodyBytes * 0.25);
  const diffStatBudget = Math.floor(availableBodyBytes * 0.25);
  const logOutput = truncateLinesToBudget(rawLogOutput, logBudget, "commit(s)");
  const diffStat = truncateLinesToBudget(rawDiffStat, diffStatBudget, "diff stat line(s)");
  const usedBodyBytes =
    Buffer.byteLength(logOutput || "(none)", "utf8") + Buffer.byteLength(diffStat || "(none)", "utf8");
  const changedFilesBudget = Math.max(0, availableBodyBytes - usedBodyBytes);
  const changedFilesBody = truncateLinesToBudget(
    changedFiles.map(formatDisplayPath).join("\n"),
    changedFilesBudget,
    "changed file(s)"
  );

  const content = truncateUtf8Bytes(
    [
      formatSection("Commit Log", logOutput),
      formatSection("Diff Stat", diffStat),
      formatSection("Changed Files", changedFilesBody)
    ].join("\n"),
    maxContextBytes
  );

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content,
    changedFiles,
    comparison
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  const hasExplicitMaxContextBytes = options.maxContextBytes !== undefined && options.maxContextBytes !== null;
  const maxContextBytes = normalizeMaxContextBytes(options.maxContextBytes, maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"],
        ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, {
      includeDiff,
      maxContextBytes,
      strictMaxContextBytes: hasExplicitMaxContextBytes
    });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef, target.resolvedBaseRef ?? target.baseRef);
    const changedFiles = parseNulDelimitedPaths(
      gitChecked(repoRoot, ["diff", "--name-only", "-z", comparison.commitRange]).stdout
    );
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange],
      maxInlineDiffBytes
    );
    includeDiff = options.includeDiff ?? (changedFiles.length <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, {
      includeDiff,
      comparison,
      changedFiles,
      maxContextBytes,
      strictMaxContextBytes: hasExplicitMaxContextBytes,
      resolvedBaseRef: target.resolvedBaseRef
    });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }),
    ...details
  };
}
