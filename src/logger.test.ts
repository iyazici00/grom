import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { EngineExecutionError } from "./engines/contract.js";
import { createLogger, loadLogLevel, logWorkflowFailure, writeLog } from "./logger.js";

test("grom-log.v7 emits closed correlated JSONL and suppresses debug by default", () => {
  const lines: string[] = [];
  const logger = createLogger({
    sink: (line) => lines.push(line),
    now: () => new Date("2026-08-03T12:00:00.000Z"),
    instanceId: "default",
  });
  logger.debug("state.transition", { runId: "run-1", state: "running" });
  logger.info("run.terminal", {
    repository: "acme/service",
    workflow: "pull_request_review",
    subject: "pull_request#328",
    deliveryId: "delivery-1",
    runId: "run-1",
    invocationId: "invocation-1",
    publicationId: "publication-1",
    exactHead: "a".repeat(40),
    state: "completed",
    verdict: "CHANGES_SUGGESTED",
    durationMs: 456_720,
    weightedTokens: 142_749,
    toolCalls: 0,
    publicationAttempts: 1,
  });
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0] as string), {
    schema_version: "grom-log.v7",
    timestamp: "2026-08-03T12:00:00.000Z",
    level: "info",
    event: "run.terminal",
    instance: "default",
    repository: "acme/service",
    workflow: "pull_request_review",
    subject: "pull_request#328",
    deliveryId: "delivery-1",
    runId: "run-1",
    invocationId: "invocation-1",
    publicationId: "publication-1",
    exactHead: "a".repeat(40),
    state: "completed",
    verdict: "CHANGES_SUGGESTED",
    durationMs: 456720,
    weightedTokens: 142749,
    toolCalls: 0,
    publicationAttempts: 1,
  });
});

test("grom-log.v7 redacts errors and never serializes arbitrary content", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => lines.push(line),
    knownSecrets: ["private-value"],
  });
  const error = Object.assign(
    new Error(`Bearer private-value\nprompt=model response repository contents ${"x".repeat(300)}`),
    { name: "UntrustedError", code: "E_FORBIDDEN" },
  );
  logger.warn("publication.failure", { runId: "run-2", error });
  const serialized = lines[0] as string;
  const record = JSON.parse(serialized) as {
    error: { name: string; code: string; message: string };
  };
  assert.equal(record.error.name, "Error");
  assert.equal(record.error.code, "E_FORBIDDEN");
  assert.ok(record.error.message.length <= 256);
  assert.doesNotMatch(serialized, /private-value|Bearer private-value/);
  assert.throws(
    () => logger.info("server.start", { payload: "secret" } as never),
    /unsupported grom-log field/,
  );
});

test("grom-log.v7 records resolved inference budgets without model content", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line), instanceId: "default" });
  logger.info("inference.budget_resolved", {
    repository: "acme/service",
    workflow: "issue_triage",
    subject: "issue#333",
    deliveryId: "delivery-333",
    runId: "run-333",
    phase: "deep",
    timeoutMs: 90_000,
    maxWeightedTokens: 32_000,
    maxOutputBytes: 65_536,
  });
  assert.deepEqual(JSON.parse(lines[0] as string), {
    schema_version: "grom-log.v7",
    timestamp: JSON.parse(lines[0] as string).timestamp,
    level: "info",
    event: "inference.budget_resolved",
    instance: "default",
    repository: "acme/service",
    workflow: "issue_triage",
    subject: "issue#333",
    deliveryId: "delivery-333",
    runId: "run-333",
    phase: "deep",
    timeoutMs: 90_000,
    maxWeightedTokens: 32_000,
    maxOutputBytes: 65_536,
  });
});

test("grom-log.v7 names the exact Issue analysis disposition", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line), instanceId: "default" });
  logger.info("inference.terminal", {
    workflow: "issue_triage",
    runId: "run-analysis",
    state: "completed",
    analysisDisposition: "needs_decomposition",
  });
  assert.deepEqual(JSON.parse(lines[0] as string), {
    schema_version: "grom-log.v7",
    timestamp: JSON.parse(lines[0] as string).timestamp,
    level: "info",
    event: "inference.terminal",
    instance: "default",
    workflow: "issue_triage",
    runId: "run-analysis",
    state: "completed",
    analysisDisposition: "needs_decomposition",
  });
});

test("grom-log.v7 retains only a bounded redacted operator diagnostic", () => {
  const lines: string[] = [];
  const logger = createLogger({
    sink: (line) => lines.push(line),
    knownSecrets: ["private-value"],
  });
  logger.info("inference.terminal", {
    runId: "run-diagnostic",
    error: new EngineExecutionError(
      "Codex process failed",
      "process_failed",
      null,
      `provider rejected private-value\n${"x".repeat(300)}`,
    ),
  });
  const record = JSON.parse(lines[0] as string) as {
    error: { diagnostic: string };
  };
  assert.ok(record.error.diagnostic.length <= 256);
  assert.doesNotMatch(record.error.diagnostic, /private-value|\n/u);
  assert.match(record.error.diagnostic, /provider rejected \[REDACTED\]/u);
});

test("a composite authorization value is redacted past its own commas", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  logger.info("runtime.error", {
    error: new EngineExecutionError(
      "request failed",
      "process_failed",
      null,
      'authorization: Digest username="grom", response="short", nonce="also-short"',
    ),
  });
  const record = JSON.parse(lines[0] as string) as { error: { diagnostic: string } };
  assert.equal(record.error.diagnostic, "authorization [REDACTED]");

  lines.length = 0;
  logger.info("runtime.error", {
    error: new EngineExecutionError(
      "request failed",
      "process_failed",
      null,
      // A folded header continues on the next line, which also needs redaction.
      'authorization: Digest username="grom",\n\tresponse="short"',
    ),
  });
  const folded = JSON.parse(lines[0] as string) as { error: { diagnostic: string } };
  assert.equal(folded.error.diagnostic, "authorization [REDACTED]");
});

// The durable JSONL log must preserve the failure reason for diagnosing outages.
test("the quota probe diagnostic keeps its provider reason in the durable log", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  logger.info("inference.terminal", {
    runId: "run-quota",
    error: new EngineExecutionError(
      "Codex quota is unavailable",
      "provider_unavailable",
      null,
      "quota probe outcome=completed exit=3 detail: ERROR codex_login::auth::manager:\n" +
        "Failed to refresh token: 401 Unauthorized\ncode: refresh_token_reused",
    ),
  });
  const record = JSON.parse(lines[0] as string) as { error: { diagnostic: string } };
  assert.match(record.error.diagnostic, /outcome=completed exit=3/u);
  assert.match(record.error.diagnostic, /code: refresh_token_reused/u);
  // sanitizeText drops the entire token line because it can contain credentials.
  assert.match(record.error.diagnostic, /Failed to refresh token \[REDACTED\]/u);
});

test("GROM_LOG_LEVEL accepts the four ordered severity thresholds", () => {
  assert.equal(loadLogLevel({}), "info");
  assert.equal(loadLogLevel({ GROM_LOG_LEVEL: "debug" }), "debug");
  assert.equal(loadLogLevel({ GROM_LOG_LEVEL: "warn" }), "warn");
  assert.equal(loadLogLevel({ GROM_LOG_LEVEL: "error" }), "error");
  assert.throws(() => loadLogLevel({ GROM_LOG_LEVEL: "trace" }), /debug, info, warn or error/);
});

test("severity thresholds emit the ordered suffix of levels", () => {
  for (const [threshold, expected] of [
    ["debug", ["debug", "info", "warn", "error"]],
    ["info", ["info", "warn", "error"]],
    ["warn", ["warn", "error"]],
    ["error", ["error"]],
  ] as const) {
    const lines: string[] = [];
    const logger = createLogger({ level: threshold, sink: (line) => lines.push(line) });
    logger.debug("state.transition");
    logger.info("server.start");
    logger.warn("run.terminal", { state: "degraded" });
    logger.error("publication.failure", { state: "failed" });
    assert.deepEqual(
      lines.map((line) => (JSON.parse(line) as { level: string }).level),
      expected,
    );
  }
});

test("dynamic severity preserves the injected logger receiver", () => {
  const logger = {
    records: [] as string[],
    debug() {},
    info() {},
    warn() {},
    error(event: string) {
      this.records.push(event);
    },
  };
  writeLog(logger, "error", "publication.failure");
  assert.deepEqual(logger.records, ["publication.failure"]);
});

test("degradations of the review context keep their codes in safe diagnostics", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  // The review path reports both codes. The closed allowlist used to discard them and leave the
  // operator with a generic error.
  for (const code of ["checkout_unavailable", "context_selection_unavailable"]) {
    logger.info("runtime.error", { error: Object.assign(new Error("degraded"), { code }) });
  }
  const codes = lines
    .map((line) => JSON.parse(line) as { error?: { code?: string } })
    .map((record) => record.error?.code);
  assert.deepEqual(codes, ["checkout_unavailable", "context_selection_unavailable"]);
});

test("quota failure retains its bounded code without inventing a publication failure", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  logWorkflowFailure(logger, {
    repository: "acme/service",
    workflow: "pull_request_review",
    subject: "pull_request#328",
    deliveryId: "delivery-quota",
    runId: "run-quota",
    state: "degraded",
    reasonCode: "budget_exhausted",
    error: new EngineExecutionError(
      "engine execution failed: budget_exhausted",
      "budget_exhausted",
    ),
  });
  const records = lines.map((line) => JSON.parse(line)) as Array<{
    level: string;
    event: string;
    state: string;
    reasonCode: string;
    error: { code?: string };
  }>;
  assert.deepEqual(
    records.map(({ level, event, state, reasonCode, error }) => ({
      level,
      event,
      state,
      reasonCode,
      error,
    })),
    [
      {
        level: "warn",
        event: "inference.terminal",
        state: "degraded",
        reasonCode: "budget_exhausted",
        error: {
          name: "EngineExecutionError",
          code: "budget_exhausted",
          message: "engine execution failed: budget_exhausted",
        },
      },
      {
        level: "warn",
        event: "run.terminal",
        state: "degraded",
        reasonCode: "budget_exhausted",
        error: {
          name: "EngineExecutionError",
          code: "budget_exhausted",
          message: "engine execution failed: budget_exhausted",
        },
      },
    ],
  );
});

test("a failure that leaves the run active is logged without a terminal claim", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  logWorkflowFailure(
    logger,
    {
      repository: "acme/grom",
      workflow: "issue_triage",
      subject: "issue#414",
      deliveryId: "delivery-outbox",
      runId: "live-triage-delivery-outbox",
      state: "publishing",
      reasonCode: "triage_outbox_not_claimed",
      error: new Error("issue comment outbox was not claimed"),
    },
    false,
  );
  const records = lines.map((line) => JSON.parse(line)) as Array<{
    level: string;
    event: string;
    state: string;
    reasonCode: string;
    runId: string;
  }>;
  assert.deepEqual(
    records.map(({ level, event, state, reasonCode, runId }) => ({
      level,
      event,
      state,
      reasonCode,
      runId,
    })),
    [
      {
        level: "error",
        event: "runtime.error",
        state: "publishing",
        reasonCode: "triage_outbox_not_claimed",
        runId: "live-triage-delivery-outbox",
      },
    ],
  );
});

test("routine cancellation and caught exceptions use different log levels", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  logWorkflowFailure(logger, {
    runId: "live-review-delivery-cancelled",
    state: "superseded",
    reasonCode: "target_ineligible",
    error: Object.assign(new Error("target became ineligible"), { code: "target_ineligible" }),
  });
  logWorkflowFailure(logger, {
    runId: "live-review-delivery-broken",
    state: "superseded",
    reasonCode: "stale_head",
    error: new Error("EBUSY: resource busy or locked"),
  });
  assert.deepEqual(
    lines.map((line) => {
      const record = JSON.parse(line) as { level: string; event: string; runId: string };
      return [record.runId, record.event, record.level];
    }),
    [
      ["live-review-delivery-cancelled", "inference.terminal", "info"],
      ["live-review-delivery-cancelled", "run.terminal", "info"],
      ["live-review-delivery-broken", "inference.terminal", "error"],
      ["live-review-delivery-broken", "run.terminal", "error"],
    ],
  );
});

test("failed workflow terminals are errors", () => {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line) });
  logWorkflowFailure(logger, {
    state: "failed",
    reasonCode: "workflow_failed",
    error: new Error("execution failed"),
  });
  assert.deepEqual(
    lines.map((line) => (JSON.parse(line) as { level: string }).level),
    ["error", "error"],
  );
});

test("every declared grom-log field is accepted at runtime", () => {
  // LogFields and the runtime allowlist must stay in sync. Missing project-owned metadata in
  // fieldNames previously caused triage to fail on its first log entry.
  const source = readFileSync(join(process.cwd(), "src", "logger.ts"), "utf8");
  const typeBlock = source.slice(
    source.indexOf("LogFields"),
    source.indexOf("}", source.indexOf("LogFields")),
  );
  const declared = [...typeBlock.matchAll(/readonly\s+(\w+)\??:/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);
  assert.ok(declared.length > 20, "field type block must be parsed");

  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line), instanceId: "default" });
  for (const field of declared) {
    assert.doesNotThrow(
      () => logger.info("server.start", { [field]: "probe" } as never),
      `grom-log field ${String(field)} is declared but rejected at runtime`,
    );
  }
});
