import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Ajv2020Module from "ajv/dist/2020.js";
import Database from "better-sqlite3";
import { buildReport, renderReportMarkdown } from "./report.js";

function createReportFixture(path: string): void {
  const database = new Database(path);
  database.exec(`
    CREATE TABLE deliveries (id TEXT, received_at_ms INTEGER, disposition TEXT, admission_state TEXT, reason_code TEXT, event_name TEXT, action TEXT);
    CREATE TABLE runs (id TEXT, delivery_id TEXT, repository_id TEXT, workflow TEXT, state TEXT, verdict TEXT, reason_code TEXT, created_at_ms INTEGER, completed_at_ms INTEGER);
    CREATE TABLE issue_analysis_results (id TEXT, delivery_id TEXT UNIQUE, run_id TEXT, disposition TEXT, created_at_ms INTEGER);
    CREATE TABLE model_invocations (id TEXT, run_id TEXT, workflow TEXT, reserved_at_ms INTEGER, finished_at_ms INTEGER, state TEXT, quota_visibility TEXT, usage_status TEXT, usage_json TEXT, provider TEXT, model TEXT, effort TEXT, invocation_role TEXT, ttft_ms INTEGER, provider_duration_ms INTEGER, wall_duration_ms INTEGER);
    CREATE TABLE admission_batches (id TEXT, first_receipt_at_ms INTEGER, quiet_deadline_at_ms INTEGER, hard_deadline_at_ms INTEGER);
    CREATE TABLE admission_events (event TEXT, action TEXT, reason_code TEXT, phase TEXT, duration_ms INTEGER, occurred_at_ms INTEGER, delivery_id TEXT);
    CREATE TABLE admission_batch_deliveries (delivery_id TEXT, linked_run_id TEXT);
    CREATE TABLE quota_observations (visibility TEXT, limit_reached INTEGER, reason_code TEXT, observed_at_ms INTEGER, provider TEXT, phase TEXT, used_percent REAL);
    CREATE TABLE run_status_comments (state TEXT, mutation_attempts INTEGER, status_key TEXT NOT NULL DEFAULT 'subject');
    CREATE TABLE run_status_comment_events (event TEXT, mutation_attempts INTEGER, occurred_at_ms INTEGER);
    CREATE TABLE findings (run_id TEXT, finding_id TEXT, severity TEXT, category TEXT, evidence_status TEXT, lifecycle_status TEXT);
    CREATE TABLE finding_inline_artifacts (repository_id TEXT, comment_id TEXT, state TEXT, updated_at_ms INTEGER);
    CREATE TABLE publications (run_id TEXT, kind TEXT, github_artifact_id TEXT, subject_number INTEGER, head_sha TEXT, state TEXT);
    CREATE TABLE publication_outbox (run_id TEXT, state TEXT, attempt_count INTEGER, authority_failure_count INTEGER);
    CREATE TABLE mcp_delegated_tasks (id TEXT, delivery_id TEXT, created_at_ms INTEGER);
    CREATE TABLE mcp_task_events (event TEXT, occurred_at_ms INTEGER);
    CREATE TABLE task_intakes (state TEXT, created_at_ms INTEGER);
    CREATE TABLE task_intake_relationships (relationship TEXT, mutation_state TEXT, created_at_ms INTEGER);
    CREATE TABLE engine_provider_assignments (provider TEXT, codex_weight INTEGER, claude_weight INTEGER, assigned_at_ms INTEGER);

    INSERT INTO deliveries VALUES
      ('delivery-1', 1000, 'admitted', 'decided', NULL, 'pull_request', 'ready_for_review'),
      ('delivery-2', 1500, 'ignored', 'decided', 'unsupported_issue_action', 'issues', 'labeled'),
      ('delivery-3', 2000, 'admitted', 'decided', NULL, 'pull_request', 'synchronize');
    INSERT INTO runs VALUES
      ('run-1', 'delivery-1', 'repo-1', 'pull_request_review', 'completed', 'CHANGES_SUGGESTED', NULL, 1100, 5100),
      ('run-2', 'delivery-2', 'repo-1', 'issue_triage', 'degraded', NULL, 'provider_failed', 1600, 2600),
      ('run-3', 'delivery-3', 'repo-1', 'pull_request_review', 'running', NULL, NULL, 2100, NULL);
    INSERT INTO issue_analysis_results VALUES ('analysis-2', 'delivery-2', 'run-2', 'no_action', 2500);
    INSERT INTO model_invocations VALUES
      ('invocation-1', 'run-1', 'pull_request_review', 1200, 2200, 'completed', 'readable', 'measured', '{"weightedTokens":100,"toolCalls":0,"uncachedInputTokens":50,"cacheReadInputTokens":25,"cacheWriteInputTokens":5,"outputTokens":20,"reasoningTokens":4}', 'codex', 'gpt-5.6-sol', 'xhigh', 'primary', 100, 800, 1000),
      ('invocation-2', 'run-2', 'issue_specification', 2300, 5300, 'completed', 'unreadable', 'measured', '{"weightedTokens":300,"toolCalls":2}', 'claude', 'claude-opus-4-7', 'xhigh', 'primary', NULL, 2500, 3000);
    INSERT INTO admission_batches VALUES
      ('batch-1', 1000, 31000, 121000),
      ('batch-2', 1500, 3500, 121500);
    INSERT INTO admission_events VALUES
      ('batch.opened', 'admission.queued', NULL, NULL, NULL, 1000, 'delivery-1'),
      ('phase.completed', 'measured', NULL, 'context', 300, 1300, 'delivery-1'),
      ('phase.completed', 'measured', NULL, 'validation', 40, 2240, 'delivery-1'),
      ('phase.completed', 'measured', NULL, 'publication', 60, 2300, 'delivery-1'),
      ('manual.joined_active', 'manual_joined', 'same_revision', NULL, NULL, 2000, 'delivery-1');
    INSERT INTO quota_observations VALUES
      ('unreadable', NULL, 'provider_unavailable', 1200, 'claude', 'before', NULL),
      ('readable', 0, NULL, 1300, 'codex', 'before', 10),
      ('readable', 0, NULL, 2300, 'codex', 'after', 12);
    INSERT INTO run_status_comments (state, mutation_attempts, status_key) VALUES
      ('active', 3, 'subject'),
      ('resolved', 2, 'subject'),
      ('resolved', 1, 'subject'),
      ('publish_failed', 5, 'subject'),
      ('active', 1, 'command:delivery-receipt');
    INSERT INTO run_status_comment_events VALUES
      ('publish_failed', 4, 100),
      ('planned', 1, 900),
      ('planned', 0, 950),
      ('resolved', 0, 2000),
      ('active', 1, 1000);
    INSERT INTO findings VALUES
      ('run-1', 'finding-1', 'high', 'correctness', 'unverified', 'open'),
      ('run-1', 'finding-2', 'high', 'security', 'unverified', 'open'),
      ('run-1', 'finding-3', 'medium', 'testing', 'verified', 'resolved'),
      ('run-1', 'finding-4', 'low', 'documentation', 'rejected', 'superseded'),
      ('run-1', NULL, 'medium', 'policy', 'structurally_valid', 'dismissed');
    INSERT INTO finding_inline_artifacts VALUES
      ('repo-1', 'comment-1', 'active', 5000),
      ('repo-1', 'comment-2', 'active', 5001);
    INSERT INTO publications VALUES
      ('run-1', 'review', '4000000001', 328, '${"a".repeat(40)}', 'active'),
      ('run-1', 'check_run', '90000000001', 328, '${"a".repeat(40)}', 'active'),
      ('run-2', 'issue_comment', NULL, 7, '${"b".repeat(40)}', 'failed');
    INSERT INTO publication_outbox VALUES
      ('run-1', 'delivered', 1, 0),
      ('run-1', 'delivered', 1, 0),
      ('run-2', 'terminal_failed', 2, 1);
    INSERT INTO mcp_delegated_tasks VALUES ('task-1', 'delivery-1', 1000);
    INSERT INTO mcp_task_events VALUES
      ('submitted', 1000),
      ('duplicate', 1500),
      ('rejected', 1600),
      ('status_read', 5200);
    INSERT INTO task_intakes VALUES ('ISSUE_CREATED', 1000), ('POSSIBLE_DUPLICATE', 1100);
    INSERT INTO task_intake_relationships VALUES ('related', 'published', 1200);
    INSERT INTO engine_provider_assignments VALUES ('codex', 50, 50, 1150), ('claude', 50, 50, 2250);
  `);
  database.close();
}

test("grom report calculates literal reliability, latency, usage, findings and censored runs", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "grom.sqlite");
  createReportFixture(path);
  const report = await buildReport({ databasePath: path, sinceMs: 500, nowMs: 10_000 });
  const schema = JSON.parse(readFileSync("schemas/grom-report.v1.schema.json", "utf8")) as object;
  const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
  ajv.addFormat("date-time", {
    type: "string",
    validate: (value: string) => !Number.isNaN(Date.parse(value)),
  });
  const validate = ajv.compile(schema);

  assert.equal(report.schema_version, "grom-report.v1");
  assert.equal(validate(report), true, JSON.stringify(validate.errors));
  assert.equal(report.deliveries.total, 3);
  assert.deepEqual(report.deliveries.ignored_reasons, [
    { key: "unsupported_issue_action", count: 1 },
  ]);
  assert.equal(report.runs.total, 3);
  assert.equal(report.runs.active, 1);
  assert.equal(report.runs.outcomes[0]?.outcome, "no_action");
  assert.deepEqual(report.latency_ms.delivery_to_completion, {
    count: 2,
    p50: 1100,
    p95: 4100,
    max: 4100,
  });
  assert.deepEqual(report.latency_ms.model, { count: 2, p50: 1000, p95: 3000, max: 3000 });
  assert.deepEqual(report.usage, {
    invocations: 2,
    total_weighted_tokens: 400,
    average_weighted_tokens: 200,
    p95_weighted_tokens: 300,
    total_tool_calls: 2,
  });
  assert.deepEqual(report.provider_usage[0], {
    provider: "codex",
    invocations: 1,
    fallback_invocations: 0,
    model_effort: [{ key: "gpt-5.6-sol/xhigh", count: 1 }],
    routing_weights: { codex: 50, claude: 50 },
    weighted_tokens: 100,
    uncached_input_tokens: 50,
    cache_read_input_tokens: 25,
    cache_write_input_tokens: 5,
    output_tokens: 20,
    reasoning_tokens: 4,
    cache_ratio: 0.3333,
    ttft_ms: { count: 1, p50: 100, p95: 100, max: 100 },
    provider_duration_ms: { count: 1, p50: 800, p95: 800, max: 800 },
    wall_duration_ms: { count: 1, p50: 1000, p95: 1000, max: 1000 },
    quota_before_percent: 10,
    quota_after_percent: 12,
    quota_delta_percent: 2,
  });
  assert.equal(report.provider_usage[1]?.uncached_input_tokens, null);
  assert.equal(report.provider_usage[1]?.cache_read_input_tokens, null);
  assert.equal(report.findings.total, 4);
  assert.equal(report.findings.inline, 2);
  assert.deepEqual(report.publications, {
    total: 3,
    success: 2,
    failure: 1,
    attempts: 4,
    authority_failures: 1,
    artifacts: [
      {
        kind: "check_run",
        github_artifact_id: "90000000001",
        run_id: "run-1",
        subject_number: 328,
        exact_head: "a".repeat(40),
        state: "active",
      },
      {
        kind: "review",
        github_artifact_id: "4000000001",
        run_id: "run-1",
        subject_number: 328,
        exact_head: "a".repeat(40),
        state: "active",
      },
      {
        kind: "issue_comment",
        github_artifact_id: null,
        run_id: "run-2",
        subject_number: 7,
        exact_head: "b".repeat(40),
        state: "failed",
      },
    ],
  });
  assert.ok(
    report.warnings.some(({ code, count }) => code === "active_censored_runs" && count === 1),
  );
  assert.ok(report.warnings.some(({ code }) => code === "no_live_triage_sample"));
  assert.match(renderReportMarkdown(report), /400 weighted tokens/);
  assert.match(renderReportMarkdown(report), /Quota: 3 observations/);
  const markdown = renderReportMarkdown(report);
  assert.doesNotMatch(markdown, /Failure notices: \d+ active/);
  assert.match(markdown, /- Failure notice events: 2 planned, 1 activated, 1 resolved/);
  assert.match(markdown, /- Failure notices on .+: 1 open, 0 planned, 2 resolved/);
  assert.match(renderReportMarkdown(report), /Phase latency: debounce/);
  assert.deepEqual(report.efficiency, {
    instance: "default",
    deliveries: 3,
    batches: 2,
    invocations: 2,
    deliveries_per_invocation: 1.5,
    avoided_invocations: [
      { key: "ineligible", count: 1 },
      { key: "manual_joined", count: 1 },
    ],
  });
  assert.equal(report.usage_accounting.productive_weighted_tokens, 100);
  assert.equal(report.usage_accounting.measured_unpublished_weighted_tokens, 300);
  assert.deepEqual(report.phase_latency_ms.queue, { count: 3, p50: 100, p95: 100, max: 100 });
  assert.deepEqual(report.phase_latency_ms.context, { count: 1, p50: 300, p95: 300, max: 300 });
  assert.equal(report.quota.observations, 3);
  assert.deepEqual(report.failure_notices, {
    events: {
      planned: 2,
      fresh_plans: 1,
      activated: 1,
      resolved: 1,
      publish_failed: 0,
    },
    current: {
      planned: 0,
      open: 1,
      resolved: 2,
      publish_failed: 1,
      subjects: 4,
      mutation_attempts: 11,
      as_of: report.window.until,
    },
  });
});

test("grom report preserves every typed Issue analysis disposition", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-dispositions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "grom.sqlite");
  createReportFixture(path);
  for (const disposition of [
    "ready_for_specification",
    "needs_clarification",
    "needs_human",
    "needs_decomposition",
    "duplicate",
    "no_action",
  ] as const) {
    const database = new Database(path);
    try {
      database
        .prepare("UPDATE issue_analysis_results SET disposition = ? WHERE id = 'analysis-2'")
        .run(disposition);
    } finally {
      database.close();
    }
    const report = await buildReport({ databasePath: path, sinceMs: 500, nowMs: 10_000 });
    assert.equal(
      report.runs.outcomes.find(({ workflow }) => workflow === "issue_triage")?.outcome,
      disposition,
    );
  }
});

test("the cache hit ratio follows provider usage semantics", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-cache-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "grom.sqlite");
  createReportFixture(path);
  const database = new Database(path);
  database.prepare("UPDATE model_invocations SET usage_json = ? WHERE id = 'invocation-2'").run(
    JSON.stringify({
      weightedTokens: 75,
      toolCalls: 0,
      uncachedInputTokens: 50,
      cacheReadInputTokens: 25,
      cacheWriteInputTokens: 5,
      outputTokens: 20,
      reasoningTokens: 4,
    }),
  );
  database.close();
  const report = await buildReport({ databasePath: path, sinceMs: 500, nowMs: 10_000 });
  const ratio = (provider: string): number | null =>
    report.provider_usage.find((usage) => usage.provider === provider)?.cache_ratio ?? null;
  assert.equal(ratio("codex"), 0.3333);
  assert.equal(ratio("claude"), 0.3125);
});

test("provider usage total is unavailable when any invocation lacks the category", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-partial-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "grom.sqlite");
  createReportFixture(path);
  const database = new Database(path);
  database
    .prepare(
      `INSERT INTO model_invocations VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "invocation-3",
      "run-2",
      "issue_specification",
      2400,
      5400,
      "completed",
      "unreadable",
      "measured",
      JSON.stringify({ weightedTokens: 10, toolCalls: 0, cacheReadInputTokens: 10 }),
      "claude",
      "claude-opus-4-7",
      "xhigh",
      "primary",
      100,
      200,
      300,
    );
  database.close();
  const report = await buildReport({ databasePath: path, sinceMs: 500, nowMs: 10_000 });
  assert.equal(
    report.provider_usage.find(({ provider }) => provider === "claude")?.cache_read_input_tokens,
    null,
  );
});

test("feedback refresh aggregates only classified reaction counts and no identities", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "grom.sqlite");
  createReportFixture(path);
  const requested: string[] = [];
  const report = await buildReport({
    databasePath: path,
    sinceMs: 500,
    nowMs: 10_000,
    repositories: [
      {
        installationId: "installation-1",
        repositoryId: "repo-1",
        owner: "acme",
        name: "service",
      },
    ],
    feedbackApi: {
      async request(_method, path) {
        requested.push(path);
        return {
          user: { login: "must-not-leak" },
          reactions: { "+1": 2, "-1": 1, confused: 3, heart: 4, total_count: 10, url: "ignored" },
        };
      },
    },
  });
  assert.equal(requested.length, 2);
  assert.deepEqual(report.feedback, {
    status: "available",
    useful: 4,
    false_positive: 2,
    unclear: 6,
    unclassified: 8,
  });
  assert.doesNotMatch(JSON.stringify(report), /must-not-leak/);
});

test("GitHub feedback failure leaves the local report available", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "grom.sqlite");
  createReportFixture(path);
  const report = await buildReport({
    databasePath: path,
    sinceMs: 500,
    nowMs: 10_000,
    repositories: [
      {
        installationId: "installation-1",
        repositoryId: "repo-1",
        owner: "acme",
        name: "service",
      },
    ],
    feedbackApi: {
      async request() {
        throw new Error("Bearer secret-value");
      },
    },
  });
  assert.equal(report.deliveries.total, 3);
  assert.deepEqual(report.feedback, {
    status: "unavailable",
    useful: 0,
    false_positive: 0,
    unclear: 0,
    unclassified: 0,
    reason: "Error",
  });
});
