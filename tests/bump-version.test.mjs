import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { bumpVersion } from "../scripts/bump-version.mjs";
import { makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");

function writeJson(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function makeVersionFixture() {
  const root = makeTempDir();

  writeJson(path.join(root, "package.json"), {
    name: "codex-plugin-agy",
    version: "1.0.0"
  });
  writeJson(path.join(root, "package-lock.json"), {
    name: "codex-plugin-agy",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "codex-plugin-agy",
        version: "1.0.0"
      }
    }
  });
  writeJson(path.join(root, "plugin.json"), {
    name: "codex-plugin-agy",
    version: "1.0.0"
  });

  return root;
}

test("bump-version updates every release manifest", () => {
  const root = makeVersionFixture();

  const result = run("node", [SCRIPT, "--root", root, "1.2.3"], {
    cwd: ROOT
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).packages[""].version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugin.json")).version, "1.2.3");
});

test("bump-version check mode reports stale metadata", () => {
  const root = makeVersionFixture();
  writeJson(path.join(root, "package.json"), {
    name: "codex-plugin-agy",
    version: "1.0.3"
  });

  const result = run("node", [SCRIPT, "--root", root, "--check"], {
    cwd: ROOT
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /package-lock\.json version/);
  assert.match(result.stderr, /plugin\.json version/);
});

test("bump-version validates all manifests before writing any file", () => {
  const root = makeVersionFixture();
  const originalPackageJson = fs.readFileSync(path.join(root, "package.json"), "utf8");
  const originalPluginJson = fs.readFileSync(path.join(root, "plugin.json"), "utf8");

  // Break package-lock.json structure (missing packages[""]) so validation fails after package.json.
  writeJson(path.join(root, "package-lock.json"), {
    name: "codex-plugin-agy",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {}
  });

  const result = run("node", [SCRIPT, "--root", root, "2.0.0"], {
    cwd: ROOT
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /packages\[""\]/);
  assert.equal(fs.readFileSync(path.join(root, "package.json"), "utf8"), originalPackageJson);
  assert.equal(fs.readFileSync(path.join(root, "plugin.json"), "utf8"), originalPluginJson);
});

test("bump-version rolls back already-updated manifests if a mid-way swap fails", () => {
  const root = makeVersionFixture();
  const originalPackageJson = fs.readFileSync(path.join(root, "package.json"), "utf8");
  const originalLockJson = fs.readFileSync(path.join(root, "package-lock.json"), "utf8");
  const originalPluginJson = fs.readFileSync(path.join(root, "plugin.json"), "utf8");

  let swapCount = 0;
  const failingFs = {
    readFileSync: fs.readFileSync.bind(fs),
    writeFileSync: fs.writeFileSync.bind(fs),
    unlinkSync: fs.unlinkSync.bind(fs),
    renameSync(src, dest) {
      if (path.basename(dest) === "plugin.json" && swapCount === 2) {
        const error = new Error("simulated EACCES on plugin.json");
        error.code = "EACCES";
        throw error;
      }
      swapCount += 1;
      return fs.renameSync(src, dest);
    }
  };

  assert.throws(() => bumpVersion(root, "2.5.0", { fsImpl: failingFs }), /simulated EACCES/);
  assert.equal(fs.readFileSync(path.join(root, "package.json"), "utf8"), originalPackageJson);
  assert.equal(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"), originalLockJson);
  assert.equal(fs.readFileSync(path.join(root, "plugin.json"), "utf8"), originalPluginJson);

  const leftoverTemps = fs.readdirSync(root).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftoverTemps, []);
});
