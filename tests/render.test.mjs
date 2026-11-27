import test from "node:test";
import assert from "node:assert/strict";

import { renderCancelReport, renderJobStatusReport, renderReviewResult, renderStatusReport, renderStoredJobResult } from "../scripts/lib/render.mjs";

test("renderReviewResult degrades gracefully when JSON is missing required review fields", () => {
  const output = renderReviewResult(
    {
      parsed: {
        verdict: "approve",
        summary: "Looks fine."
      },
      rawOutput: JSON.stringify({
        verdict: "approve",
        summary: "Looks fine."
      }),
      parseError: null
    },
    {
      reviewLabel: "Adversarial Review",
      targetLabel: "working tree diff"
    }
  );

  assert.match(output, /Codex returned JSON with an unexpected review shape\./);
  assert.match(output, /Missing array `findings`\./);
  assert.match(output, /Raw final message:/);
});

test("renderStoredJobResult prefers rendered output for structured review jobs", () => {
  const output = renderStoredJobResult(
    {
      id: "review-123",
      status: "completed",
      title: "Codex Adversarial Review",
      jobClass: "review",
      threadId: "thr_123"
    },
    {
      threadId: "thr_123",
      rendered: "# Codex Adversarial Review\n\nTarget: working tree diff\nVerdict: needs-attention\n",
      result: {
        result: {
          verdict: "needs-attention",
          summary: "One issue.",
          findings: [],
          next_steps: []
        },
        rawOutput:
          '{"verdict":"needs-attention","summary":"One issue.","findings":[],"next_steps":[]}'
      }
    }
  );

  assert.match(output, /^# Codex Adversarial Review/);
  assert.doesNotMatch(output, /^\{/);
  assert.match(output, /Codex session ID: thr_123/);
  assert.match(output, /Resume in Codex: codex resume thr_123/);
});

test("renderStatusReport, renderJobStatusReport, and renderCancelReport emit Antigravity slash commands", () => {
  const statusOutput = renderStatusReport({
    sessionRuntime: { label: "direct startup" },
    config: { stopReviewGate: false },
    running: [
      {
        id: "task-123",
        kindLabel: "rescue",
        status: "running",
        phase: "running",
        elapsed: "3s",
        threadId: "thr_1",
        summary: "Fix bug"
      }
    ],
    latestFinished: null,
    recent: [],
    needsReview: false
  });
  assert.match(statusOutput, /`\/codex-status task-123`<br>`\/codex-cancel task-123`/);
  assert.doesNotMatch(statusOutput, /\/codex:/);

  const jobOutput = renderJobStatusReport({
    id: "task-123",
    status: "completed",
    jobClass: "task",
    write: true
  });
  assert.match(jobOutput, /Result: \/codex-result task-123/);
  assert.match(jobOutput, /Review changes: \/codex-review --wait/);
  assert.match(jobOutput, /Stricter review: \/codex-adversarial-review --wait/);

  const cancelOutput = renderCancelReport({
    id: "task-123",
    title: "Codex Task",
    summary: "Fix bug"
  });
  assert.match(cancelOutput, /`\/codex-status`/);
});
