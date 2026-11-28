import test from "node:test";
import assert from "node:assert/strict";

import {
  renderCancelReport,
  renderJobStatusReport,
  renderReviewResult,
  renderStatusReport,
  renderStoredJobResult,
  validateReviewResultSchema
} from "../scripts/lib/render.mjs";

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
  assert.doesNotMatch(output, /Resume in Codex:/);
});

test("renderStoredJobResult includes codex resume command only for resumable task threads", () => {
  const taskOutput = renderStoredJobResult(
    {
      id: "task-123",
      status: "completed",
      title: "Codex Task",
      jobClass: "task",
      resumable: true,
      threadId: "thr_task_123"
    },
    {
      threadId: "thr_task_123",
      resumable: true,
      result: { rawOutput: "Fixed the bug." }
    }
  );
  assert.match(taskOutput, /Codex session ID: thr_task_123/);
  assert.match(taskOutput, /Resume in Codex: codex resume thr_task_123/);

  const stopGateOutput = renderStoredJobResult(
    {
      id: "stop-gate-1",
      status: "completed",
      title: "Codex Stop Gate Review",
      kind: "stop-review-gate",
      jobClass: "stop-gate",
      resumable: false,
      threadId: "thr_stop_1"
    },
    {
      threadId: "thr_stop_1",
      resumable: false,
      result: { rawOutput: "ALLOW: clean." }
    }
  );
  assert.match(stopGateOutput, /Codex session ID: thr_stop_1/);
  assert.doesNotMatch(stopGateOutput, /Resume in Codex:/);
});

test("validateReviewResultSchema enforces review-output.schema.json constraints", () => {
  const valid = {
    verdict: "needs-attention",
    summary: "One finding.",
    findings: [
      {
        severity: "high",
        title: "Race condition",
        body: "Concurrent writes can collide.",
        file: "scripts/lib/state.mjs",
        line_start: 10,
        line_end: 20,
        confidence: 0.9,
        recommendation: "Add a cross-process lock."
      }
    ],
    next_steps: ["Add concurrency tests."]
  };
  assert.equal(validateReviewResultSchema(valid), null);
  assert.match(validateReviewResultSchema({ ...valid, verdict: "maybe" }), /verdict/i);
  assert.match(validateReviewResultSchema({ ...valid, extra: true }), /Unexpected top-level property/i);
  assert.match(
    validateReviewResultSchema({
      ...valid,
      findings: [{ ...valid.findings[0], confidence: 1.5 }]
    }),
    /confidence/i
  );
  assert.match(
    validateReviewResultSchema({
      ...valid,
      next_steps: [""]
    }),
    /next_steps\[0\]/
  );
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
