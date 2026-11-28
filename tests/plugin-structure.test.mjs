import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, "Expected YAML frontmatter block.");
  const rawYaml = match[1];
  const body = match[2];
  const fields = {};
  const lines = rawYaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) {
      continue;
    }
    const key = kv[1];
    const value = kv[2].trim();
    if (value === ">-" || value === ">" || value === "|-" || value === "|") {
      const blockLines = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i += 1;
        blockLines.push(lines[i].trim());
      }
      fields[key] = blockLines.join(" ");
    } else {
      fields[key] = value;
    }
  }
  return { rawYaml, fields, body };
}

test("plugin.json contains only supported Antigravity top-level keys and valid metadata", () => {
  const manifestPath = path.join(ROOT, "plugin.json");
  assert.equal(fs.existsSync(manifestPath), true);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  const allowedKeys = new Set([
    "name",
    "displayName",
    "version",
    "description",
    "logo",
    "suggestedPrompts",
    "author",
    "homepage",
    "repository",
    "disabled"
  ]);

  for (const key of Object.keys(manifest)) {
    assert.equal(allowedKeys.has(key), true, `Unexpected plugin.json key: ${key}`);
  }

  assert.equal(manifest.name, "codex-plugin-agy");
  assert.equal(manifest.displayName, "Codex for Antigravity");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.equal(Array.isArray(manifest.suggestedPrompts), true);
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.equal(manifest.author?.name, "helebest");
  assert.match(manifest.homepage, /^https:\/\/github\.com\/helebest\/codex-plugin-agy/);
  assert.match(manifest.repository, /^https:\/\/github\.com\/helebest\/codex-plugin-agy/);

  const logoPath = path.join(ROOT, manifest.logo);
  assert.equal(fs.existsSync(logoPath), true);
  const svg = fs.readFileSync(logoPath, "utf8");
  assert.match(svg, /<svg[^>]*viewBox="0 0 128 128"/);
});

test("hooks.json registers a flat Stop handler pointing to stop-review-gate-hook.mjs", () => {
  const hooksPath = path.join(ROOT, "hooks.json");
  assert.equal(fs.existsSync(hooksPath), true);
  const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));

  const stopHook = hooks["codex-stop-review-gate"];
  assert.ok(stopHook && Array.isArray(stopHook.Stop));
  assert.equal(stopHook.Stop.length, 1);
  assert.deepEqual(stopHook.Stop[0], {
    type: "command",
    command: "node ./scripts/stop-review-gate-hook.mjs",
    timeout: 900
  });
});

test("repository has no Claude Code legacy artifacts or idle rules directory", () => {
  assert.equal(fs.existsSync(path.join(ROOT, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "plugins")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "rules")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "scripts", "session-lifecycle-hook.mjs")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "scripts", "lib", "claude-session-transfer.mjs")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "tests", "commands.test.mjs")), false);
});

test("AGENTS.md and NOTICE exist with required maintainer and Apache attribution details", () => {
  const agentsMd = fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  assert.match(agentsMd, /npm run check-version/);
  assert.match(agentsMd, /npm test/);
  assert.match(agentsMd, /npm run build/);
  assert.match(agentsMd, /hooks\.json/);

  const notice = fs.readFileSync(path.join(ROOT, "NOTICE"), "utf8");
  assert.match(notice, /Copyright 2026 OpenAI/);
  assert.match(notice, /helebest/);
  assert.match(notice, /codex-plugin-agy/);
});

test("agents/codex-rescue.md defines a valid Antigravity subagent", () => {
  const agentPath = path.join(ROOT, "agents", "codex-rescue.md");
  assert.equal(fs.existsSync(agentPath), true);
  const { rawYaml, fields, body } = parseFrontmatter(fs.readFileSync(agentPath, "utf8"));

  assert.equal(fields.name, "codex-rescue");
  assert.equal(fields.subagent, "true");
  assert.equal(fields.mainAgent, "false");
  assert.match(rawYaml, /^tools:\s*\[read_file,\s*write_file,\s*run_command,\s*manage_task\]$/m);
  assert.ok(fields.description && fields.description.length > 10);
  assert.match(body, /--prompt-file/);
  assert.match(body, /BypassSandbox:\s*true/);
  assert.match(body, /--session-id "<Conversation ID>"/);
  assert.doesNotMatch(body, /CLAUDE_PLUGIN_ROOT|codex:codex-rescue/);
});

test("all 8 skills have compliant frontmatters, literal node paths, and embedded guardrails", () => {
  const expectedSkills = [
    "codex-review",
    "codex-adversarial-review",
    "codex-rescue",
    "codex-setup",
    "codex-status",
    "codex-result",
    "codex-cancel",
    "gpt-5-4-prompting"
  ];

  const skillsDir = path.join(ROOT, "skills");
  assert.deepEqual(fs.readdirSync(skillsDir).sort(), [...expectedSkills].sort());

  for (const skillName of expectedSkills) {
    const skillPath = path.join(skillsDir, skillName, "SKILL.md");
    assert.equal(fs.existsSync(skillPath), true, `Missing ${skillPath}`);
    const content = fs.readFileSync(skillPath, "utf8");
    const { rawYaml, fields, body } = parseFrontmatter(content);

    assert.equal(fields.name, skillName, `${skillName} frontmatter name mismatch`);
    assert.ok(fields.description && fields.description.length > 5, `${skillName} missing description`);
    assert.doesNotMatch(rawYaml, /user-invocable|disable-model-invocation|allowed-tools|argument-hint/);
    assert.doesNotMatch(content, /CLAUDE_PLUGIN_ROOT|\$ARGUMENTS|\/codex:/);

    if (skillName.startsWith("codex-")) {
      assert.match(body, /node "<plugin_root>\/scripts\/codex-companion\.mjs"/);
      assert.match(body, /BypassSandbox:\s*true/);
      assert.match(body, /--session-id "<Conversation ID>"/);
    }
  }

  for (const reviewSkill of ["codex-review", "codex-adversarial-review", "codex-result"]) {
    const content = fs.readFileSync(path.join(skillsDir, reviewSkill, "SKILL.md"), "utf8");
    assert.match(content, /\bSTOP\b/);
    assert.match(content, /verbatim/i);
  }

  for (const interactiveSkill of ["codex-review", "codex-adversarial-review"]) {
    const content = fs.readFileSync(path.join(skillsDir, interactiveSkill, "SKILL.md"), "utf8");
    assert.match(content, /WaitMsBeforeAsync:\s*500/);
    assert.match(content, /agy -p/);
    assert.match(content, /strip `--background`/i);
  }

  const rescueContent = fs.readFileSync(path.join(skillsDir, "codex-rescue", "SKILL.md"), "utf8");
  assert.match(rescueContent, /invoke_subagent/);
  assert.match(rescueContent, /agy -p/);

  for (const questionSkill of ["codex-review", "codex-adversarial-review", "codex-rescue", "codex-setup"]) {
    const content = fs.readFileSync(path.join(skillsDir, questionSkill, "SKILL.md"), "utf8");
    assert.match(content, /\(Recommended\)\s+[A-Za-z]/);
    assert.doesNotMatch(content, /[A-Za-z]\s+\(Recommended\)/);
  }
});
