#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const TARGETS = [
  {
    file: "package.json",
    values: [
      {
        label: "version",
        get: (json) => json.version,
        set: (json, version) => {
          json.version = version;
        }
      }
    ]
  },
  {
    file: "package-lock.json",
    values: [
      {
        label: "version",
        get: (json) => json.version,
        set: (json, version) => {
          json.version = version;
        }
      },
      {
        label: "packages[\"\"].version",
        get: (json) => json.packages?.[""]?.version,
        set: (json, version) => {
          requireObject(json.packages?.[""], "package-lock.json packages[\"\"]");
          json.packages[""].version = version;
        }
      }
    ]
  },
  {
    file: "plugin.json",
    values: [
      {
        label: "version",
        get: (json) => json.version,
        set: (json, version) => {
          json.version = version;
        }
      }
    ]
  }
];

function usage() {
  return [
    "Usage:",
    "  node scripts/bump-version.mjs <version>",
    "  node scripts/bump-version.mjs --check [version]",
    "",
    "Options:",
    "  --check       Verify manifest versions. Uses package.json when version is omitted.",
    "  --root <dir>  Run against a different repository root.",
    "  --help        Print this help."
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    check: false,
    root: process.cwd(),
    version: null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--check") {
      options.check = true;
    } else if (arg === "--root") {
      const root = argv[i + 1];
      if (!root) {
        throw new Error("--root requires a directory.");
      }
      options.root = root;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (options.version) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    } else {
      options.version = arg;
    }
  }

  options.root = path.resolve(options.root);
  return options;
}

function validateVersion(version) {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Expected a semver-like version such as 1.0.0, got: ${version}`);
  }
}

function requireObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an object.`);
  }
}

function readJson(root, file, fsImpl = fs) {
  const filePath = path.join(root, file);
  const raw = fsImpl.readFileSync(filePath, "utf8");
  const json = JSON.parse(raw);
  requireObject(json, file);
  return { filePath, raw, json };
}

function safeUnlink(filePath, fsImpl = fs) {
  try {
    fsImpl.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // Ignore best-effort cleanup errors.
    }
  }
}

function makeTempPath(filePath, suffix) {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.bump-${process.pid}-${Date.now()}-${suffix}.tmp`
  );
}

function readPackageVersion(root) {
  const { json: packageJson } = readJson(root, "package.json");
  if (typeof packageJson.version !== "string") {
    throw new Error("package.json version must be a string.");
  }
  validateVersion(packageJson.version);
  return packageJson.version;
}

export function checkVersions(root, expectedVersion, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const mismatches = [];

  for (const target of TARGETS) {
    const { json } = readJson(root, target.file, fsImpl);
    for (const value of target.values) {
      const actual = value.get(json);
      if (actual !== expectedVersion) {
        mismatches.push(`${target.file} ${value.label}: expected ${expectedVersion}, found ${actual ?? "<missing>"}`);
      }
    }
  }

  return mismatches;
}

export function bumpVersion(root, version, options = {}) {
  validateVersion(version);
  const fsImpl = options.fsImpl ?? fs;

  // Phase 1: read, validate, and stage all updated manifest payloads in memory before touching disk.
  const plannedWrites = [];
  for (const target of TARGETS) {
    const { filePath, raw, json } = readJson(root, target.file, fsImpl);
    const before = JSON.stringify(json);

    for (const value of target.values) {
      value.set(json, version);
    }

    if (JSON.stringify(json) !== before) {
      plannedWrites.push({
        file: target.file,
        filePath,
        originalText: raw,
        nextText: `${JSON.stringify(json, null, 2)}\n`,
        tempPath: null
      });
    }
  }

  if (plannedWrites.length === 0) {
    return [];
  }

  // Phase 2: write all staged payloads to sibling temporary files.
  const staged = [];
  try {
    for (let i = 0; i < plannedWrites.length; i += 1) {
      const entry = plannedWrites[i];
      const tempPath = makeTempPath(entry.filePath, `stage-${i}`);
      fsImpl.writeFileSync(tempPath, entry.nextText, "utf8");
      entry.tempPath = tempPath;
      staged.push(entry);
    }
  } catch (error) {
    for (const entry of staged) {
      if (entry.tempPath) {
        safeUnlink(entry.tempPath, fsImpl);
      }
    }
    throw error;
  }

  // Phase 3: atomically swap staged files into place, rolling back already-swapped files on failure.
  const committed = [];
  try {
    for (const entry of plannedWrites) {
      fsImpl.renameSync(entry.tempPath, entry.filePath);
      entry.tempPath = null;
      committed.push(entry);
    }
  } catch (error) {
    for (const entry of plannedWrites) {
      if (entry.tempPath) {
        safeUnlink(entry.tempPath, fsImpl);
        entry.tempPath = null;
      }
    }

    const rollbackErrors = [];
    for (let i = committed.length - 1; i >= 0; i -= 1) {
      const entry = committed[i];
      const rollbackTemp = makeTempPath(entry.filePath, `rollback-${i}`);
      try {
        fsImpl.writeFileSync(rollbackTemp, entry.originalText, "utf8");
        fsImpl.renameSync(rollbackTemp, entry.filePath);
      } catch {
        safeUnlink(rollbackTemp, fsImpl);
        try {
          fsImpl.writeFileSync(entry.filePath, entry.originalText, "utf8");
        } catch (rollbackError) {
          rollbackErrors.push(
            `${entry.file}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
          );
        }
      }
    }

    if (rollbackErrors.length > 0) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${detail}\nRollback also failed for:\n${rollbackErrors.join("\n")}`);
    }
    throw error;
  }

  return committed.map((entry) => entry.file);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const version = options.version ?? (options.check ? readPackageVersion(options.root) : null);
  if (!version) {
    throw new Error(`Missing version.\n\n${usage()}`);
  }
  validateVersion(version);

  if (options.check) {
    const mismatches = checkVersions(options.root, version);
    if (mismatches.length > 0) {
      throw new Error(`Version metadata is out of sync:\n${mismatches.join("\n")}`);
    }
    console.log(`All version metadata matches ${version}.`);
    return;
  }

  const changedFiles = bumpVersion(options.root, version);
  const touched = changedFiles.length > 0 ? changedFiles.join(", ") : "no files changed";
  console.log(`Set version metadata to ${version}: ${touched}.`);
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
