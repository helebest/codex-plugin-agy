import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  collectReviewContext,
  formatUntrackedFile,
  formatUntrackedFilesWithBudget,
  getWorkingTreeState,
  readBoundedGitStatus,
  resolveReviewTarget
} from "../scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, `origin/${branchName}`);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget uses origin remote ref when only remote default branch exists", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd });
  run("git", ["checkout", "-b", "feature/remote-only"], { cwd });
  run("git", ["branch", "-D", "main"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature-remote-only');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "origin/main");
  assert.match(context.content, /feature-remote-only/);
});

test("resolveReviewTarget prefers origin/HEAD over stale local default branch while keeping explicit --base intact", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "v1"], { cwd });

  // Advance origin/main ahead of stale local main.
  run("git", ["checkout", "-b", "feature/work"], { cwd });
  fs.writeFileSync(path.join(cwd, "upstream.js"), "export const upstream = 'UPSTREAM_COMMIT';\n");
  run("git", ["add", "upstream.js"], { cwd });
  run("git", ["commit", "-m", "upstream"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd });

  // Feature commit on top of origin/main.
  fs.writeFileSync(path.join(cwd, "feature.js"), "export const feature = 'FEATURE_COMMIT';\n");
  run("git", ["add", "feature.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const autoTarget = resolveReviewTarget(cwd, {});
  const autoContext = collectReviewContext(cwd, autoTarget);

  assert.equal(autoTarget.mode, "branch");
  assert.equal(autoTarget.baseRef, "origin/main");
  assert.deepEqual(autoContext.changedFiles, ["feature.js"]);
  assert.match(autoContext.content, /FEATURE_COMMIT/);
  assert.doesNotMatch(autoContext.content, /UPSTREAM_COMMIT/);

  // Explicit --base main must still compare against local main.
  const explicitTarget = resolveReviewTarget(cwd, { base: "main" });
  const explicitContext = collectReviewContext(cwd, explicitTarget);

  assert.equal(explicitTarget.mode, "branch");
  assert.equal(explicitTarget.baseRef, "main");
  assert.deepEqual(explicitContext.changedFiles, ["feature.js", "upstream.js"]);
  assert.match(explicitContext.content, /UPSTREAM_COMMIT/);
});

test("resolveReviewTarget ignores dangling refs/remotes/origin/HEAD and falls back cleanly", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "v1"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/deleted-default"], { cwd });
  run("git", ["checkout", "-b", "feature/dangling"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "v2"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
  assert.match(context.content, /console\.log\('v2'\)/);
});

test("resolveReviewTarget prefers origin/main over stale local main when origin/HEAD is unset", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "v1"], { cwd });

  // Advance refs/remotes/origin/main ahead of local main without setting refs/remotes/origin/HEAD.
  run("git", ["checkout", "-b", "feature/no-origin-head"], { cwd });
  fs.writeFileSync(path.join(cwd, "upstream.js"), "export const upstream = 'UPSTREAM_NO_HEAD';\n");
  run("git", ["add", "upstream.js"], { cwd });
  run("git", ["commit", "-m", "upstream"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });

  fs.writeFileSync(path.join(cwd, "feature.js"), "export const feature = 'FEATURE_NO_HEAD';\n");
  run("git", ["add", "feature.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "origin/main");
  assert.deepEqual(context.changedFiles, ["feature.js"]);
  assert.match(context.content, /FEATURE_NO_HEAD/);
  assert.doesNotMatch(context.content, /UPSTREAM_NO_HEAD/);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", (t) => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  try {
    fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));
  } catch (error) {
    if (process.platform === "win32" && error?.code === "EPERM") {
      t.skip("Windows symlink creation requires Developer Mode or elevated privileges.");
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /skipped: symlink/i);
});

test("collectReviewContext never reads valid untracked symlinks pointing outside the repository", (t) => {
  const outsideDir = makeTempDir();
  const secretPath = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(secretPath, "OUTSIDE_SECRET_DO_NOT_LEAK\n");

  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  try {
    fs.symlinkSync(secretPath, path.join(cwd, "external-secret-link.txt"));
  } catch (error) {
    if (process.platform === "win32" && error?.code === "EPERM") {
      t.skip("Windows file symlink creation requires Developer Mode or elevated privileges.");
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### external-secret-link\.txt/);
  assert.match(context.content, /skipped: symlink/i);
  assert.doesNotMatch(context.content, /OUTSIDE_SECRET_DO_NOT_LEAK/);
});

test("collectReviewContext blocks directory symlinks/junctions pointing outside the repository", (t) => {
  const outsideDir = makeTempDir();
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "JUNCTION_SECRET_DO_NOT_LEAK\n");

  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  try {
    fs.symlinkSync(outsideDir, path.join(cwd, "linked-outside-dir"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform === "win32" && error?.code === "EPERM") {
      t.skip("Windows symlink/junction creation is not permitted in this environment.");
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.doesNotMatch(context.content, /JUNCTION_SECRET_DO_NOT_LEAK/);
  assert.match(context.content, /skipped: (symlink|path outside repository)/i);
});

test("formatUntrackedFile enforces lstat, containment, non-regular, and ELOOP checks deterministically", () => {
  const repoRoot = path.resolve(makeTempDir());
  const outsideFile = path.resolve(makeTempDir(), "outside-secret.txt");

  // 1. Path traversal rejected before touching filesystem.
  assert.match(
    formatUntrackedFile(repoRoot, "../outside-secret.txt", {
      fsImpl: {
        lstatSync() {
          throw new Error("lstatSync should not be called for escaping relative path");
        }
      }
    }),
    /skipped: path outside repository/i
  );

  // 2. Valid symlink rejected by lstatSync before open/read.
  let opened = false;
  const symlinkOutput = formatUntrackedFile(repoRoot, "secret-link.txt", {
    fsImpl: {
      lstatSync() {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, size: 12 };
      },
      openSync() {
        opened = true;
        throw new Error("openSync must not be called for symlinks");
      }
    }
  });
  assert.equal(opened, false);
  assert.match(symlinkOutput, /skipped: symlink/i);

  // 3. Ancestor symlink resolving outside repo root rejected by realpath containment before open.
  const escapeOutput = formatUntrackedFile(repoRoot, "linked-dir/secret.txt", {
    fsImpl: {
      lstatSync() {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 20 };
      },
      realpathSync(targetPath) {
        return path.resolve(targetPath) === repoRoot ? repoRoot : outsideFile;
      },
      openSync() {
        opened = true;
        throw new Error("openSync must not be called for escaped paths");
      }
    }
  });
  assert.equal(opened, false);
  assert.match(escapeOutput, /skipped: path outside repository/i);

  // 4. Non-regular file (e.g. FIFO/socket) rejected before open.
  const fifoOutput = formatUntrackedFile(repoRoot, "named-pipe", {
    fsImpl: {
      lstatSync() {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false, size: 0 };
      },
      openSync() {
        opened = true;
        throw new Error("openSync must not be called for non-regular files");
      }
    }
  });
  assert.equal(opened, false);
  assert.match(fifoOutput, /skipped: non-regular file/i);

  // 5. TOCTOU swap to symlink caught by O_NOFOLLOW ELOOP.
  const eloopOutput = formatUntrackedFile(repoRoot, "raced-file.txt", {
    fsImpl: {
      constants: fs.constants,
      lstatSync() {
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 10 };
      },
      realpathSync(targetPath) {
        return path.resolve(targetPath);
      },
      openSync() {
        const error = new Error("ELOOP");
        error.code = "ELOOP";
        throw error;
      }
    }
  });
  assert.match(eloopOutput, /skipped: symlink/i);

  // 6. Valid in-repo filename starting with ".." (e.g. "..env") is NOT falsely rejected as traversal.
  const dotDotPath = path.join(repoRoot, "..env");
  fs.writeFileSync(dotDotPath, "DOTDOT_ENV_VALUE=1\n");
  const dotDotOutput = formatUntrackedFile(repoRoot, "..env");
  assert.match(dotDotOutput, /### \.\.env/);
  assert.match(dotDotOutput, /DOTDOT_ENV_VALUE=1/);
  assert.doesNotMatch(dotDotOutput, /skipped: path outside repository/i);
});

test("collectReviewContext handles non-ASCII and leading-space filenames without git quoting corruption", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  run("git", ["config", "core.quotepath", "true"], { cwd });
  fs.writeFileSync(path.join(cwd, "base.js"), "export const base = 1;\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const chineseName = "中文文件.js";
  const leadingSpaceName = " leading-space.js";
  const stagedChineseName = "已暂存.js";
  const unstagedChineseName = "未暂存.js";
  fs.writeFileSync(path.join(cwd, unstagedChineseName), 'export const v = 1;\n');
  run("git", ["add", unstagedChineseName], { cwd });
  run("git", ["commit", "-m", "track unicode file"], { cwd });

  fs.writeFileSync(path.join(cwd, stagedChineseName), 'export const staged = true;\n');
  run("git", ["add", stagedChineseName], { cwd });
  fs.writeFileSync(path.join(cwd, unstagedChineseName), 'export const v = 2;\n');
  fs.writeFileSync(path.join(cwd, chineseName), 'export const msg = "CHINESE_FILE_CONTENT";\n');
  fs.writeFileSync(path.join(cwd, leadingSpaceName), 'export const msg = "LEADING_SPACE_CONTENT";\n');

  const state = getWorkingTreeState(cwd);
  assert.ok(state.staged.includes(stagedChineseName));
  assert.ok(state.unstaged.includes(unstagedChineseName));
  assert.ok(state.untracked.includes(chineseName), `expected ${chineseName} in ${JSON.stringify(state.untracked)}`);
  assert.ok(
    state.untracked.includes(leadingSpaceName),
    `expected ${JSON.stringify(leadingSpaceName)} in ${JSON.stringify(state.untracked)}`
  );

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### 中文文件\.js/);
  assert.match(context.content, /### " leading-space\.js"/);
  assert.match(context.content, /CHINESE_FILE_CONTENT/);
  assert.match(context.content, /LEADING_SPACE_CONTENT/);
  assert.doesNotMatch(context.content, /skipped: unreadable file/i);
});

test("collectReviewContext preserves non-ASCII filenames in branch diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  run("git", ["config", "core.quotepath", "true"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/unicode"], { cwd });

  const chineseName = "文档说明.md";
  fs.writeFileSync(path.join(cwd, chineseName), "# 标题\n");
  run("git", ["add", chineseName], { cwd });
  run("git", ["commit", "-m", "add unicode file"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.deepEqual(context.changedFiles, [chineseName]);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

test("collectReviewContext enforces shared context byte budget on untracked files in lightweight mode", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "changed-a";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "changed-b";\n');

  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(
      path.join(cwd, `untracked-${i}.js`),
      `export const marker = "UNTRACKED_BUDGET_${i}_${"z".repeat(400)}";\n`
    );
  }

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 1800 });

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 8);
  assert.match(context.content, /UNTRACKED_BUDGET_1_/);
  assert.doesNotMatch(context.content, /UNTRACKED_BUDGET_6_/);
  assert.match(context.content, /omitted \d+ untracked file\(s\) due to 1800 byte context budget/i);
  assert.match(context.content, /## Changed Files[\s\S]*untracked-6\.js/);
  assert.ok(Buffer.byteLength(context.content, "utf8") < 4096);
});

test("collectReviewContext enforces shared maxInlineDiffBytes budget on untracked files in inline-diff mode", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "export const base = 1;\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  fs.writeFileSync(path.join(cwd, "u1.js"), `export const u1 = "INLINE_U1_${"a".repeat(350)}";\n`);
  fs.writeFileSync(path.join(cwd, "u2.js"), `export const u2 = "INLINE_U2_${"b".repeat(350)}";\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 800 });

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 2);
  assert.match(context.content, /INLINE_U1_/);
  assert.doesNotMatch(context.content, /INLINE_U2_/);
  assert.match(context.content, /omitted 1 untracked file\(s\) due to 800 byte context budget/i);
  assert.match(context.content, /- u2\.js/);
});

test("collectReviewContext bounds Git Status, Changed Files, and Untracked Files together for many untracked files", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "export const base = 1;\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  fs.mkdirSync(path.join(cwd, "nested-long-directory-name"), { recursive: true });
  for (let i = 1; i <= 60; i += 1) {
    const padded = String(i).padStart(2, "0");
    fs.writeFileSync(
      path.join(cwd, "nested-long-directory-name", `untracked-sample-file-${padded}.js`),
      `export const item${padded} = "${"x".repeat(200)}";\n`
    );
  }

  const budget = 1200;
  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: budget });

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 60);
  assert.match(context.content, /more status line\(s\) omitted due to context budget/i);
  assert.match(context.content, /more changed file\(s\) omitted due to context budget/i);
  assert.match(context.content, /omitted \d+ untracked file\(s\) due to 1200 byte context budget/i);
  assert.ok(
    Buffer.byteLength(context.content, "utf8") <= budget,
    `expected content strictly <= ${budget} bytes, got ${Buffer.byteLength(context.content, "utf8")}`
  );
});

test("collectReviewContext strictly enforces small UTF-8 byte budgets like 128 bytes", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "export const base = 1;\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  for (let i = 1; i <= 10; i += 1) {
    fs.writeFileSync(path.join(cwd, `tracked-${i}.js`), `export const t${i} = 1;\n`);
  }
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "add tracked"], { cwd });

  for (let i = 1; i <= 10; i += 1) {
    fs.writeFileSync(path.join(cwd, `tracked-${i}.js`), `export const t${i} = 2;\n`);
  }
  fs.writeFileSync(path.join(cwd, "untracked-中文.js"), "export const u = '内容';\n");

  const wtTarget = resolveReviewTarget(cwd, { scope: "working-tree" });
  const wtContext = collectReviewContext(cwd, wtTarget, { includeDiff: false, maxContextBytes: 128 });
  assert.ok(
    Buffer.byteLength(wtContext.content, "utf8") <= 128,
    `expected working-tree content <= 128 bytes, got ${Buffer.byteLength(wtContext.content, "utf8")}`
  );

  // Also test lightweight branch context with small budget.
  run("git", ["checkout", "-b", "feature/small-budget"], { cwd });
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "feature changes"], { cwd });

  const branchTarget = resolveReviewTarget(cwd, { base: "main" });
  const branchContext = collectReviewContext(cwd, branchTarget, { includeDiff: false, maxContextBytes: 128 });
  assert.ok(
    Buffer.byteLength(branchContext.content, "utf8") <= 128,
    `expected branch content <= 128 bytes, got ${Buffer.byteLength(branchContext.content, "utf8")}`
  );
});

test("readBoundedGitStatus truncates ENOBUFS fallback output and handles double ENOBUFS", () => {
  const cwd = makeTempDir();
  const enobufs = new Error("stdout maxBuffer length exceeded");
  enobufs.code = "ENOBUFS";

  const longTrackedStatus = Array.from({ length: 100 }, (_, i) => ` M src/module-${i}/file-${i}.js`).join("\n");
  const boundedFallback = readBoundedGitStatus(cwd, 160, {
    gitImpl(_cwd, args) {
      if (args.includes("--untracked-files=all")) {
        return { status: null, signal: null, stdout: "", stderr: "", error: enobufs };
      }
      return { status: 0, signal: null, stdout: longTrackedStatus, stderr: "", error: null };
    }
  });
  assert.ok(
    Buffer.byteLength(boundedFallback, "utf8") <= 160,
    `expected fallback <= 160 bytes, got ${Buffer.byteLength(boundedFallback, "utf8")}`
  );
  assert.match(boundedFallback, /omitted/i);

  const doubleEnobufs = readBoundedGitStatus(cwd, 160, {
    gitImpl() {
      return { status: null, signal: null, stdout: "", stderr: "", error: enobufs };
    }
  });
  assert.ok(Buffer.byteLength(doubleEnobufs, "utf8") <= 160);
  assert.match(doubleEnobufs, /exceeded buffer/i);
});

test("formatUntrackedFilesWithBudget handles huge file arrays without argument-spread stack overflow", () => {
  const cwd = makeTempDir();
  const hugeList = Array.from({ length: 150_000 }, (_, i) => `dir/file-${i}.js`);
  const { body, omittedCount } = formatUntrackedFilesWithBudget(cwd, hugeList, 300, 1000, cwd);
  assert.ok(omittedCount > 149_990);
  assert.ok(
    Buffer.byteLength(body, "utf8") <= 300,
    `expected untracked body <= 300 bytes, got ${Buffer.byteLength(body, "utf8")}`
  );
  assert.match(body, /omitted \d+ untracked file\(s\)/i);
});

test("formatUntrackedFile preserves trailing backslash filenames on POSIX", () => {
  const repoRoot = path.resolve(makeTempDir());
  let inspectedPath = null;
  const output = formatUntrackedFile(repoRoot, "trailing-backslash\\", {
    platform: "linux",
    fsImpl: {
      lstatSync(targetPath) {
        inspectedPath = targetPath;
        return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false, size: 0 };
      }
    }
  });

  assert.equal(inspectedPath, path.resolve(repoRoot, "trailing-backslash\\"));
  assert.match(output, /skipped: non-regular file/i);
});

test("collectReviewContext strictly honors explicit maxContextBytes even in inline-diff mode", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "export const base = 1;\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "only-untracked.js"), `export const x = "${"a".repeat(300)}";\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxContextBytes: 128 });
  assert.equal(context.inputMode, "inline-diff");
  assert.ok(
    Buffer.byteLength(context.content, "utf8") <= 128,
    `expected inline-diff content <= 128 bytes when maxContextBytes=128, got ${Buffer.byteLength(context.content, "utf8")}`
  );
});
