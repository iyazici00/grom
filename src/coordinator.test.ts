import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { InferenceCoordinator, RetryableInferenceError } from "./coordinator.js";
import { digestJson, EngineExecutionError } from "./engines/contract.js";
import { codedError, runFailureReasonCode } from "./github-run-status-comment.js";
import { applyMigrations } from "./storage/migrations.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

const installationId = "10001";
const repositoryId = "20002";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const mergeBaseSha = "c".repeat(40);
const digest = (character: string): string => `sha256:${character.repeat(64)}`;
const interruptedContext = { schema_version: "context-manifest.v4", run_id: "run-1" };
const interruptedInventory = [
  { path: "src/app.ts", status: "modified", additions: 1, deletions: 0 },
];
const interruptedReviewInput = {
  version: "review-analysis-input.v1" as const,
  contextManifest: interruptedContext,
  contextManifestDigest: digestJson(interruptedContext),
  inventory: interruptedInventory,
  inventoryDigest: digestJson(interruptedInventory),
  changedCount: interruptedInventory.length,
  diffDigest: digestJson("interrupted diff"),
  requestPromptDigest: digestJson("interrupted prompt"),
};
const targetObservation = (observedHeadSha: string = headSha) => ({
  baseSha,
  headSha: observedHeadSha,
  mergeBaseSha,
  policyHash: digest("2"),
  targetEligible: true,
});
const executeCommand = (
  runId: string = "run-1",
  attemptId: string = "attempt-1",
  observedHeadSha: string = headSha,
) => ({
  claim: "initial" as const,
  runId,
  attemptId,
  attemptNumber: 1,
  expectedVersion: 0,
  observation: targetObservation(observedHeadSha),
});

interface FixtureDatabase {
  readonly path: string;
  close(): void;
}

function createFixtureDatabase(
  options: {
    readonly runState?: "queued" | "preparing" | "running" | "publishing";
    readonly stateVersion?: number;
    readonly updatedAtMs?: number;
    readonly leaseOwner?: string | null;
    readonly leaseExpiresAtMs?: number | null;
    readonly maxAttempts?: number;
    readonly maxRetryBackoffMs?: number;
    readonly resultDigest?: string | null;
    readonly verdict?:
      | "NO_BLOCKERS"
      | "CHANGES_REQUIRED"
      | "CHANGES_SUGGESTED"
      | "INSUFFICIENT_EVIDENCE"
      | null;
  } = {},
): FixtureDatabase {
  const directory = mkdtempSync(join(tmpdir(), "grom-coordinator-"));
  const path = join(directory, "grom.sqlite");
  const database = new Database(path);
  applyMigrations(database);
  database
    .prepare(
      `INSERT INTO deliveries (
        id, github_delivery_id, installation_id, repository_id, event_name,
        subject_type, subject_number, payload_json, payload_digest, disposition,
        received_at_ms
      ) VALUES (
        'delivery-1', 'github-delivery-1', ?, ?, 'pull_request',
        'pull_request', 42, '{}', ?, 'admitted', 1
      )`,
    )
    .run(installationId, repositoryId, digest("1"));
  database
    .prepare(
      `INSERT INTO runs (
        id, delivery_id, workflow, installation_id, repository_id,
        subject_type, subject_number, state, state_version, max_attempts,
        max_retry_backoff_ms,
        base_sha, head_sha, merge_base_sha,
        policy_hash, configuration_hash, idempotency_key, budgets_json,
        context_manifest_digest, result_digest, verdict, available_at_ms,
        lease_owner, lease_expires_at_ms, created_at_ms, updated_at_ms
      ) VALUES (
        'run-1', 'delivery-1', 'pull_request_review', ?, ?,
        'pull_request', 42, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review:run-1',
        '{"max_tokens":4096}', ?, ?, ?, 1, ?, ?, 1, ?
      )`,
    )
    .run(
      installationId,
      repositoryId,
      options.runState ?? "queued",
      options.stateVersion ?? 0,
      options.maxAttempts ?? 2,
      options.maxRetryBackoffMs ?? 100,
      baseSha,
      headSha,
      mergeBaseSha,
      digest("2"),
      digest("3"),
      digest("4"),
      options.resultDigest ?? null,
      options.verdict ?? null,
      options.leaseOwner ?? null,
      options.leaseExpiresAtMs ?? null,
      options.updatedAtMs ?? 1,
    );
  database.close();
  return {
    path,
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function createPendingDeliveryDatabase(): FixtureDatabase {
  const directory = mkdtempSync(join(tmpdir(), "grom-delivery-"));
  const path = join(directory, "grom.sqlite");
  const database = new Database(path);
  applyMigrations(database);
  database
    .prepare(
      `INSERT INTO deliveries (
        id, github_delivery_id, installation_id, repository_id, event_name,
        subject_type, subject_number, payload_json, payload_digest,
        admission_state, received_at_ms
      ) VALUES (
        'delivery-pending', 'github-delivery-pending', ?, ?, 'pull_request',
        'pull_request', 42, '{}', ?, 'pending', 1
      )`,
    )
    .run(installationId, repositoryId, digest("9"));
  database.close();
  return {
    path,
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

const admittedRun = () => ({
  id: "run-admitted",
  workflow: "pull_request_review" as const,
  baseSha,
  headSha,
  mergeBaseSha,
  policyHash: digest("2"),
  configurationHash: digest("3"),
  idempotencyKey: "review:admitted",
  budgets: { max_tokens: 4096 },
  maxAttempts: 2,
  maxRetryBackoffMs: 100,
  contextManifestDigest: digest("4"),
  availableAtMs: 10,
  createdAtMs: 10,
});

function insertSecondRun(path: string): void {
  const database = new Database(path);
  database
    .prepare(
      `INSERT INTO deliveries (
        id, github_delivery_id, installation_id, repository_id, event_name,
        subject_type, subject_number, payload_json, payload_digest, disposition, received_at_ms
      ) VALUES ('delivery-2', 'github-delivery-2', ?, ?, 'pull_request',
        'pull_request', 43, '{}', ?, 'admitted', 1)`,
    )
    .run(installationId, repositoryId, digest("6"));
  database
    .prepare(
      `INSERT INTO runs (
        id, delivery_id, workflow, installation_id, repository_id, subject_type,
        subject_number, state, base_sha, head_sha, merge_base_sha, policy_hash,
        configuration_hash, idempotency_key, budgets_json, context_manifest_digest,
        available_at_ms, created_at_ms, updated_at_ms
      ) SELECT 'run-2', 'delivery-2', workflow, installation_id, repository_id,
        subject_type, 43, state, base_sha, ?, merge_base_sha, policy_hash,
        configuration_hash, 'review:run-2', budgets_json, context_manifest_digest,
        available_at_ms, created_at_ms, updated_at_ms FROM runs WHERE id = 'run-1'`,
    )
    .run("d".repeat(40));
  database.close();
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
} {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition was not reached");
}

async function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), 3_000);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

test("inference receives immutable data and holds no SQLite writer transaction", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const barrier = deferred<{ resultDigest: string }>();
  let inferenceStarted = false;
  const execution = coordinator.execute(executeCommand(), async (...args) => {
    assert.equal(args.length, 3);
    const [input, signal, attempt] = args;
    inferenceStarted = true;
    assert.equal(signal instanceof AbortSignal, true);
    assert.deepEqual(attempt, { attemptId: "attempt-1", attemptNumber: 1 });
    assert.equal(Object.isFrozen(input), true);
    assert.equal(Object.isFrozen(input.budgets), true);
    assert.deepEqual(structuredClone(input), input);
    assert.equal("database" in input, false);
    assert.equal("repository" in input, false);
    assert.equal("databasePath" in input, false);
    assert.deepEqual(Object.keys(input).sort(), [
      "baseSha",
      "budgets",
      "configurationHash",
      "contextManifestDigest",
      "headSha",
      "installationId",
      "mergeBaseSha",
      "policyHash",
      "repositoryId",
      "runId",
      "subjectNumber",
      "workflow",
    ]);
    return barrier.promise;
  });

  await waitUntil(() => inferenceStarted);
  const observer = new Database(fixture.path);
  observer.pragma("busy_timeout = 0");
  assert.doesNotThrow(() => {
    observer.exec("BEGIN IMMEDIATE");
    observer.exec("ROLLBACK");
  });

  barrier.resolve({ resultDigest: digest("5") });
  await execution;
  assert.deepEqual(
    observer.prepare("SELECT state, result_digest FROM attempts WHERE id = 'attempt-1'").get(),
    { state: "completed", result_digest: digest("5") },
  );
  assert.deepEqual(
    observer
      .prepare("SELECT state, state_version, result_digest FROM runs WHERE id = 'run-1'")
      .get(),
    { state: "validating", state_version: 3, result_digest: digest("5") },
  );
  assert.deepEqual(
    observer
      .prepare("SELECT from_state, to_state FROM run_transition_events ORDER BY sequence")
      .all(),
    [
      { from_state: "queued", to_state: "preparing" },
      { from_state: "preparing", to_state: "running" },
      { from_state: "running", to_state: "validating" },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("attempt result and run result commit atomically", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const observer = new Database(fixture.path);
  observer.exec(`CREATE TRIGGER reject_run_result
    BEFORE UPDATE OF result_digest ON runs
    WHEN NEW.result_digest IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'reject run result'); END`);

  await assert.rejects(
    coordinator.execute(executeCommand(), async () => ({
      resultDigest: digest("5"),
    })),
    /reject run result/,
  );
  assert.deepEqual(
    observer.prepare("SELECT state, result_digest FROM attempts WHERE id = 'attempt-1'").get(),
    { state: "failed", result_digest: null },
  );
  assert.deepEqual(observer.prepare("SELECT result_digest FROM runs WHERE id = 'run-1'").get(), {
    result_digest: null,
  });
  observer.close();
  await repository.close();
  fixture.close();
});

test("inference may run concurrently while durable writes stay usable", async () => {
  const first = createFixtureDatabase();
  insertSecondRun(first.path);
  const repository = await openCoordinatorRepository(first.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const firstBarrier = deferred<{ resultDigest: string }>();
  const secondBarrier = deferred<{ resultDigest: string }>();
  let active = 0;
  let maximumActive = 0;
  const execute = (
    runId: string,
    attemptId: string,
    barrier: ReturnType<typeof deferred<{ resultDigest: string }>>,
  ) =>
    coordinator.execute(
      executeCommand(runId, attemptId, runId === "run-2" ? "d".repeat(40) : headSha),
      async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        const result = await barrier.promise;
        active -= 1;
        return result;
      },
    );
  const executions = [
    execute("run-1", "attempt-1", firstBarrier),
    execute("run-2", "attempt-2", secondBarrier),
  ];
  await waitUntil(() => maximumActive === 2);
  secondBarrier.resolve({ resultDigest: digest("8") });
  await waitUntil(() => active === 1);
  firstBarrier.resolve({ resultDigest: digest("7") });
  await Promise.all(executions);

  const observer = new Database(first.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT run_id, state, result_digest FROM attempts ORDER BY id").all(),
    [
      { run_id: "run-1", state: "completed", result_digest: digest("7") },
      { run_id: "run-2", state: "completed", result_digest: digest("8") },
    ],
  );
  assert.deepEqual(observer.prepare("SELECT id, result_digest FROM runs ORDER BY id").all(), [
    { id: "run-1", result_digest: digest("7") },
    { id: "run-2", result_digest: digest("8") },
  ]);
  observer.close();
  await repository.close();
  first.close();
});

test("write queue continues after a rejected result commit", async () => {
  const fixture = createFixtureDatabase();
  insertSecondRun(fixture.path);
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const observer = new Database(fixture.path);
  observer.exec(`CREATE TRIGGER reject_first_run_result
    BEFORE UPDATE OF result_digest ON runs
    WHEN NEW.id = 'run-1' AND NEW.result_digest IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'reject first result'); END`);

  await assert.rejects(
    coordinator.execute(executeCommand(), async () => ({
      resultDigest: digest("7"),
    })),
    /reject first result/,
  );
  await coordinator.execute(executeCommand("run-2", "attempt-2", "d".repeat(40)), async () => ({
    resultDigest: digest("8"),
  }));
  assert.deepEqual(
    observer.prepare("SELECT state, result_digest FROM attempts ORDER BY id").all(),
    [
      { state: "failed", result_digest: null },
      { state: "completed", result_digest: digest("8") },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("superseding a running inference cancels its attempt and fences its result", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const barrier = deferred<{ resultDigest: string }>();
  let started = false;
  const execution = coordinator.execute(executeCommand(), async () => {
    started = true;
    return barrier.promise;
  });
  await waitUntil(() => started);
  assert.equal(
    repository.transitionRun({
      eventId: "supersede-running",
      runId: "run-1",
      expectedState: "running",
      expectedVersion: 2,
      to: "superseded",
      reasonCode: "stale_head",
      observation: targetObservation("e".repeat(40)),
      atMs: 20,
    }),
    3,
  );
  barrier.resolve({ resultDigest: digest("5") });
  await assert.rejects(execution, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /inference failed and its failure record could not be persisted/);
    assert.match(
      (error as AggregateError & { operatorDiagnostic?: string }).operatorDiagnostic ?? "",
      /^original=TransitionConflictError persistence=TransitionConflictError:/,
    );
    return true;
  });

  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT state, result_digest FROM attempts WHERE id = 'attempt-1'").get(),
    { state: "cancelled", result_digest: null },
  );
  assert.deepEqual(
    observer.prepare("SELECT state, result_digest FROM runs WHERE id = 'run-1'").get(),
    { state: "superseded", result_digest: null },
  );
  assert.deepEqual(
    observer
      .prepare("SELECT attempt_id FROM run_transition_events WHERE id = 'supersede-running'")
      .get(),
    { attempt_id: "attempt-1" },
  );
  assert.deepEqual(
    observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(),
    { state: "superseded", reasonCode: "stale_head" },
    "work that will not be delivered terminalizes its run",
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("stale or terminal runs never invoke model inference", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  let invoked = false;
  await assert.rejects(
    coordinator.execute(executeCommand("run-1", "attempt-stale", "e".repeat(40)), async () => {
      invoked = true;
      return { resultDigest: digest("5") };
    }),
    /transition conflicts with durable state/,
  );
  repository.transitionRun({
    eventId: "cancel-before-start",
    runId: "run-1",
    expectedState: "queued",
    expectedVersion: 0,
    to: "cancelled",
    reasonCode: "operator_cancelled",
    observation: targetObservation(),
    atMs: 5,
  });
  await assert.rejects(
    coordinator.execute(
      { ...executeCommand("run-1", "attempt-terminal"), expectedVersion: 1 },
      async () => {
        invoked = true;
        return { resultDigest: digest("5") };
      },
    ),
    /transition conflicts with durable state/,
  );
  assert.equal(invoked, false);
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT count(*) FROM attempts").pluck().get(), 0);
  observer.close();
  await repository.close();
  fixture.close();
});

test("startup recovery cancels an interrupted model run without retry or invented usage", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  repository.claimInitialAttempt({
    preparingEventId: "interrupted-preparing",
    runningEventId: "interrupted-running",
    attemptId: "attempt-interrupted",
    runId: "run-1",
    attemptNumber: 1,
    expectedVersion: 0,
    observation: targetObservation(),
    startedAtMs: 10,
  });
  assert.deepEqual(
    repository.reserveModelInvocation({
      id: "invocation-interrupted",
      runId: "run-1",
      installationId,
      repositoryId,
      workflow: "pull_request_review",
      reviewInput: interruptedReviewInput,
      quotaVisibility: "readable",
      windowMs: 86_400_000,
      repositoryLimit: 10,
      instanceLimit: 10,
      atMs: 11,
    }),
    { admitted: true },
  );

  const recovered = repository.reconcileInterruptedModelRuns(20);
  assert.deepEqual(recovered, [
    {
      runId: "run-1",
      installationId,
      repositoryId,
      workflow: "pull_request_review",
      subjectType: "pull_request",
      subjectNumber: 42,
      commandDeliveryId: null,
      reasonCode: "shutdown",
      outcome: "failed",
    },
  ]);
  assert.deepEqual(repository.reconcileInterruptedModelRuns(21), []);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "cancelled",
    reason_code: "shutdown",
  });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM attempts").get(), {
    state: "cancelled",
    reason_code: "shutdown",
  });
  assert.deepEqual(
    observer
      .prepare(
        "SELECT state, usage_status AS usageStatus, terminal_reason AS terminalReason FROM model_invocations",
      )
      .get(),
    {
      state: "cancelled",
      usageStatus: "unavailable_after_cancel",
      terminalReason: "shutdown",
    },
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT analysis_status AS status, analysis_reason AS reason
        FROM review_analysis_records`,
      )
      .get(),
    { status: "incomplete", reason: "shutdown" },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("startup recovery finalizes a reserved invocation whose run is already terminal", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  repository.claimInitialAttempt({
    preparingEventId: "terminal-preparing",
    runningEventId: "terminal-running",
    attemptId: "attempt-terminal",
    runId: "run-1",
    attemptNumber: 1,
    expectedVersion: 0,
    observation: targetObservation(),
    startedAtMs: 10,
  });
  assert.deepEqual(
    repository.reserveModelInvocation({
      id: "invocation-terminal",
      runId: "run-1",
      installationId,
      repositoryId,
      workflow: "pull_request_review",
      reviewInput: interruptedReviewInput,
      quotaVisibility: "readable",
      windowMs: 86_400_000,
      repositoryLimit: 10,
      instanceLimit: 10,
      atMs: 11,
    }),
    { admitted: true },
  );
  repository.transitionRun({
    eventId: "terminal-failure",
    runId: "run-1",
    expectedState: "running",
    expectedVersion: 2,
    to: "failed",
    reasonCode: "inference_failed",
    observation: targetObservation(),
    atMs: 20,
  });

  assert.equal(repository.reconcileOrphanModelInvocations(21), 1);
  assert.equal(repository.reconcileOrphanModelInvocations(22), 0);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT state, usage_status AS usageStatus, failure_code AS failureCode
        FROM model_invocations`,
      )
      .get(),
    {
      state: "failed",
      usageStatus: "unavailable",
      failureCode: "coordinator_interrupted",
    },
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT analysis_status AS status, analysis_reason AS reason
        FROM review_analysis_records`,
      )
      .get(),
    { status: "failed", reason: "coordinator_interrupted" },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("startup recovery reclaims a run interrupted while waiting for its retry", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const claimed = repository.claimInitialAttempt({
    preparingEventId: "backoff-preparing",
    runningEventId: "backoff-running",
    attemptId: "attempt-backoff",
    runId: "run-1",
    attemptNumber: 1,
    expectedVersion: 0,
    observation: targetObservation(),
    startedAtMs: 10,
  });
  repository.scheduleRunRetry({
    eventId: "backoff-retry",
    runId: "run-1",
    expectedVersion: claimed.runVersion,
    observation: targetObservation(),
    attemptId: "attempt-backoff",
    nextAttemptId: "attempt-backoff-2",
    reasonCode: "transient_provider",
    retryAtMs: 60,
    atMs: 11,
  });

  const recovered = repository.reconcileInterruptedModelRuns(20);
  assert.equal(recovered.length, 1, "a run stranded in backoff is recovered, not left running");

  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "cancelled",
    reason_code: "shutdown",
  });
  assert.deepEqual(observer.prepare("SELECT state FROM attempts ORDER BY attempt_number").all(), [
    { state: "retryable_failed" },
    { state: "cancelled" },
  ]);
  observer.close();
  await repository.close();
  fixture.close();
});

test("startup recovery terminalizes a validating run without repeating inference", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const claimed = repository.claimInitialAttempt({
    preparingEventId: "validating-preparing",
    runningEventId: "validating-running",
    attemptId: "attempt-validating",
    runId: "run-1",
    attemptNumber: 1,
    expectedVersion: 0,
    observation: targetObservation(),
    startedAtMs: 10,
  });
  repository.completeAttempt({
    eventId: "validating-result",
    attemptId: "attempt-validating",
    runId: "run-1",
    expectedVersion: claimed.runVersion,
    observation: targetObservation(),
    resultDigest: digest("5"),
    finishedAtMs: 11,
  });
  assert.equal(repository.reconcileInterruptedModelRuns(20).length, 1);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "cancelled",
    reason_code: "shutdown",
  });
  observer.close();
  await repository.close();
  fixture.close();
});

test("run transitions use CAS and append immutable audit events", async () => {
  const fixture = createFixtureDatabase({ updatedAtMs: 5 });
  const repository = await openCoordinatorRepository(fixture.path);
  assert.throws(
    () =>
      repository.transitionRun({
        eventId: "non-atomic-preparing",
        runId: "run-1",
        expectedState: "queued",
        expectedVersion: 0,
        to: "preparing",
        observation: targetObservation(),
        atMs: 10,
      }),
    /attempt lifecycle transitions require their atomic repository command/,
  );
  assert.throws(
    () =>
      repository.transitionRun({
        eventId: "false-stale-reason",
        runId: "run-1",
        expectedState: "queued",
        expectedVersion: 0,
        to: "superseded",
        reasonCode: "stale_head",
        observation: targetObservation(),
        atMs: 11,
      }),
    /transition conflicts with durable state/,
  );
  assert.throws(
    () =>
      repository.transitionRun({
        eventId: "regressing-time",
        runId: "run-1",
        expectedState: "queued",
        expectedVersion: 0,
        to: "failed",
        reasonCode: "internal_error",
        observation: targetObservation(),
        atMs: 4,
      }),
    /transition conflicts with durable state/,
  );
  assert.equal(
    repository.transitionRun({
      eventId: "transition-1",
      runId: "run-1",
      expectedState: "queued",
      expectedVersion: 0,
      to: "superseded",
      reasonCode: "stale_head",
      observation: targetObservation("e".repeat(40)),
      atMs: 20,
    }),
    1,
  );
  assert.throws(
    () =>
      repository.transitionRun({
        eventId: "stale-command",
        runId: "run-1",
        expectedState: "queued",
        expectedVersion: 0,
        to: "failed",
        reasonCode: "internal_error",
        observation: targetObservation(),
        atMs: 21,
      }),
    /transition conflicts with durable state/,
  );

  const observer = new Database(fixture.path);
  assert.deepEqual(
    observer
      .prepare(
        `SELECT state, state_version, reason_code, retry_after_ms,
          updated_at_ms, completed_at_ms, head_sha, policy_hash
        FROM runs WHERE id = 'run-1'`,
      )
      .get(),
    {
      state: "superseded",
      state_version: 1,
      reason_code: "stale_head",
      retry_after_ms: null,
      updated_at_ms: 20,
      completed_at_ms: 20,
      head_sha: headSha,
      policy_hash: digest("2"),
    },
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT sequence, event_kind, from_state, to_state, reason_code,
          observed_head_sha, observed_policy_hash
        FROM run_transition_events ORDER BY sequence`,
      )
      .all(),
    [
      {
        sequence: 1,
        event_kind: "transition",
        from_state: "queued",
        to_state: "superseded",
        reason_code: "stale_head",
        observed_head_sha: "e".repeat(40),
        observed_policy_hash: digest("2"),
      },
    ],
  );
  assert.throws(
    () => observer.prepare("UPDATE run_transition_events SET reason_code = 'changed'").run(),
    /append-only/,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("degraded terminal state may retain diagnostic retry_after without rescheduling", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  assert.equal(
    repository.transitionRun({
      eventId: "degraded-rate-limit",
      runId: "run-1",
      expectedState: "queued",
      expectedVersion: 0,
      to: "degraded",
      reasonCode: "rate_limited",
      retryAfterMs: 600,
      observation: targetObservation(),
      atMs: 100,
    }),
    1,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare("SELECT state, retry_after_ms, available_at_ms, completed_at_ms FROM runs")
      .get(),
    {
      state: "degraded",
      retry_after_ms: 600,
      available_at_ms: 1,
      completed_at_ms: 100,
    },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("terminal entry cancels an active attempt from every non-terminal run state", async () => {
  const fixture = createFixtureDatabase({ runState: "preparing" });
  const setup = new Database(fixture.path);
  setup
    .prepare(
      `INSERT INTO attempts (
        id, run_id, installation_id, repository_id, attempt_number,
        state, created_at_ms
      ) VALUES ('attempt-queued', 'run-1', ?, ?, 1, 'queued', 1)`,
    )
    .run(installationId, repositoryId);
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  repository.transitionRun({
    eventId: "cancel-preparing",
    runId: "run-1",
    expectedState: "preparing",
    expectedVersion: 0,
    to: "cancelled",
    reasonCode: "operator_cancelled",
    observation: targetObservation(),
    atMs: 10,
  });
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, finished_at_ms FROM attempts").get(), {
    state: "cancelled",
    finished_at_ms: 10,
  });
  assert.deepEqual(observer.prepare("SELECT state FROM runs").get(), { state: "cancelled" });
  assert.deepEqual(observer.prepare("SELECT attempt_id FROM run_transition_events").get(), {
    attempt_id: "attempt-queued",
  });
  observer.close();
  await repository.close();
  fixture.close();
});

test("review completion requires delivered canonical Review and Check Run", async () => {
  const fixture = createFixtureDatabase({
    runState: "publishing",
    updatedAtMs: 5,
    resultDigest: digest("5"),
    verdict: "NO_BLOCKERS",
  });
  const insertArtifact = (kind: "review" | "check_run", suffix: string): void => {
    const database = new Database(fixture.path);
    database
      .prepare(
        `INSERT INTO publications (
          id, run_id, installation_id, repository_id, subject_number, head_sha,
          policy_hash, kind, state, github_artifact_id, idempotency_key, payload_digest,
          created_at_ms, updated_at_ms
        ) VALUES (?, 'run-1', ?, ?, 42, ?, ?, ?, 'active', ?, ?, ?, 5, 5)`,
      )
      .run(
        `publication-${suffix}`,
        installationId,
        repositoryId,
        headSha,
        digest("2"),
        kind,
        `github-${suffix}`,
        `publication:${suffix}`,
        digest("6"),
      );
    database
      .prepare(
        `INSERT INTO publication_outbox (
          id, run_id, publication_id, installation_id, repository_id,
          subject_number, head_sha, policy_hash, operation, state,
          idempotency_key, payload_json, payload_digest, available_at_ms,
          created_at_ms, updated_at_ms, delivered_at_ms
        ) VALUES (?, 'run-1', ?, ?, ?, 42, ?, ?, 'create', 'delivered',
          ?, '{}', ?, 5, 5, 5, 5)`,
      )
      .run(
        `outbox-${suffix}`,
        `publication-${suffix}`,
        installationId,
        repositoryId,
        headSha,
        digest("2"),
        `outbox:${suffix}`,
        digest("7"),
      );
    database.close();
  };
  insertArtifact("review", "review");
  let repository = await openCoordinatorRepository(fixture.path);
  assert.throws(
    () =>
      repository.transitionRun({
        eventId: "complete-with-one-artifact",
        runId: "run-1",
        expectedState: "publishing",
        expectedVersion: 0,
        to: "completed",
        observation: targetObservation(),
        atMs: 10,
      }),
    /requires delivered Review and Check Run/,
  );
  await repository.close();
  insertArtifact("check_run", "check");
  repository = await openCoordinatorRepository(fixture.path);
  assert.equal(
    repository.transitionRun({
      eventId: "complete-with-both-artifacts",
      runId: "run-1",
      expectedState: "publishing",
      expectedVersion: 0,
      to: "completed",
      observation: targetObservation(),
      atMs: 10,
    }),
    1,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, state_version FROM runs").get(), {
    state: "completed",
    state_version: 1,
  });
  assert.equal(observer.prepare("SELECT count(*) FROM run_transition_events").pluck().get(), 1);
  observer.close();
  await repository.close();
  fixture.close();
});

test("retry atomically closes the active attempt and schedules one successor", async () => {
  const fixture = createFixtureDatabase({
    runState: "running",
    stateVersion: 2,
    updatedAtMs: 5,
    leaseOwner: "worker-1",
    leaseExpiresAtMs: 100,
  });
  const setup = new Database(fixture.path);
  setup
    .prepare(
      `INSERT INTO attempts (
        id, run_id, installation_id, repository_id, attempt_number,
        state, created_at_ms, started_at_ms
      ) VALUES ('attempt-1', 'run-1', ?, ?, 1, 'running', 5, 5)`,
    )
    .run(installationId, repositoryId);
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  assert.equal(
    repository.scheduleRunRetry({
      eventId: "retry-1",
      runId: "run-1",
      expectedVersion: 2,
      observation: targetObservation(),
      attemptId: "attempt-1",
      nextAttemptId: "attempt-2",
      reasonCode: "transient_provider",
      retryAtMs: 20,
      atMs: 10,
    }),
    3,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT state, state_version, reason_code, retry_after_ms,
          available_at_ms, lease_owner, lease_expires_at_ms
        FROM runs WHERE id = 'run-1'`,
      )
      .get(),
    {
      state: "running",
      state_version: 3,
      reason_code: "transient_provider",
      retry_after_ms: 20,
      available_at_ms: 20,
      lease_owner: null,
      lease_expires_at_ms: null,
    },
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT id, state, reason_code, retry_after_ms, finished_at_ms
        FROM attempts ORDER BY attempt_number`,
      )
      .all(),
    [
      {
        id: "attempt-1",
        state: "retryable_failed",
        reason_code: "transient_provider",
        retry_after_ms: 20,
        finished_at_ms: 10,
      },
      {
        id: "attempt-2",
        state: "queued",
        reason_code: null,
        retry_after_ms: 20,
        finished_at_ms: null,
      },
    ],
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT event_kind, from_state, to_state, reason_code, attempt_id
        FROM run_transition_events WHERE id = 'retry-1'`,
      )
      .get(),
    {
      event_kind: "retry",
      from_state: "running",
      to_state: "running",
      reason_code: "transient_provider",
      attempt_id: "attempt-1",
    },
  );
  observer.close();
  assert.throws(
    () =>
      repository.claimRetryAttempt({
        attemptId: "attempt-2",
        runId: "run-1",
        attemptNumber: 2,
        expectedVersion: 3,
        leaseOwner: "worker-2",
        leaseExpiresAtMs: 100,
        observation: targetObservation(),
        startedAtMs: 19,
      }),
    /transition conflicts with durable state/,
  );
  repository.claimRetryAttempt({
    attemptId: "attempt-2",
    runId: "run-1",
    attemptNumber: 2,
    expectedVersion: 3,
    leaseOwner: "worker-2",
    leaseExpiresAtMs: 100,
    observation: targetObservation(),
    startedAtMs: 20,
  });
  const restarted = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    restarted.prepare("SELECT state, started_at_ms FROM attempts WHERE id = 'attempt-2'").get(),
    { state: "running", started_at_ms: 20 },
  );
  restarted.close();
  await repository.close();
  fixture.close();
});

test("retry rolls back when the successor attempt cannot be inserted", async () => {
  const fixture = createFixtureDatabase({
    runState: "running",
    stateVersion: 2,
    updatedAtMs: 5,
  });
  const setup = new Database(fixture.path);
  setup
    .prepare(
      `INSERT INTO attempts (
        id, run_id, installation_id, repository_id, attempt_number,
        state, created_at_ms, started_at_ms
      ) VALUES ('attempt-1', 'run-1', ?, ?, 1, 'running', 5, 5)`,
    )
    .run(installationId, repositoryId);
  setup.exec(`CREATE TRIGGER reject_retry_successor
    BEFORE INSERT ON attempts WHEN NEW.id = 'attempt-2'
    BEGIN SELECT RAISE(ABORT, 'reject retry successor'); END`);
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  assert.throws(
    () =>
      repository.scheduleRunRetry({
        eventId: "retry-1",
        runId: "run-1",
        expectedVersion: 2,
        observation: targetObservation(),
        attemptId: "attempt-1",
        nextAttemptId: "attempt-2",
        reasonCode: "transient_provider",
        retryAtMs: 20,
        atMs: 10,
      }),
    /reject retry successor/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT state, retry_after_ms, finished_at_ms FROM attempts").all(),
    [{ state: "running", retry_after_ms: null, finished_at_ms: null }],
  );
  assert.deepEqual(
    observer.prepare("SELECT state, state_version, reason_code FROM runs WHERE id = 'run-1'").get(),
    { state: "running", state_version: 2, reason_code: null },
  );
  assert.equal(observer.prepare("SELECT count(*) FROM run_transition_events").pluck().get(), 0);
  observer.close();
  await repository.close();
  fixture.close();
});

test("retry budget exhaustion degrades the run without creating a successor", async () => {
  const fixture = createFixtureDatabase({
    runState: "running",
    stateVersion: 2,
    updatedAtMs: 5,
    maxAttempts: 1,
  });
  const setup = new Database(fixture.path);
  setup
    .prepare(
      `INSERT INTO attempts (
        id, run_id, installation_id, repository_id, attempt_number,
        state, created_at_ms, started_at_ms
      ) VALUES ('attempt-1', 'run-1', ?, ?, 1, 'running', 5, 5)`,
    )
    .run(installationId, repositoryId);
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  assert.equal(
    repository.scheduleRunRetry({
      eventId: "retry-exhausted",
      runId: "run-1",
      expectedVersion: 2,
      observation: targetObservation(),
      attemptId: "attempt-1",
      nextAttemptId: "attempt-never-created",
      reasonCode: "transient_provider",
      retryAtMs: 20,
      atMs: 10,
    }),
    3,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT state, reason_code, state_version FROM runs WHERE id = 'run-1'").get(),
    { state: "degraded", reason_code: "budget_exhausted", state_version: 3 },
  );
  assert.deepEqual(observer.prepare("SELECT id, state, reason_code FROM attempts").all(), [
    { id: "attempt-1", state: "failed", reason_code: "budget_exhausted" },
  ]);
  await repository.close();
  observer.close();
  fixture.close();
});

test("retry backoff cannot exceed the immutable run limit", async () => {
  const fixture = createFixtureDatabase({
    runState: "running",
    stateVersion: 2,
    updatedAtMs: 5,
    maxRetryBackoffMs: 9,
  });
  const setup = new Database(fixture.path);
  setup
    .prepare(
      `INSERT INTO attempts (
        id, run_id, installation_id, repository_id, attempt_number,
        state, created_at_ms, started_at_ms
      ) VALUES ('attempt-1', 'run-1', ?, ?, 1, 'running', 5, 5)`,
    )
    .run(installationId, repositoryId);
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  assert.throws(
    () =>
      repository.scheduleRunRetry({
        eventId: "retry-too-late",
        runId: "run-1",
        expectedVersion: 2,
        observation: targetObservation(),
        attemptId: "attempt-1",
        nextAttemptId: "attempt-2",
        reasonCode: "transient_provider",
        retryAtMs: 20,
        atMs: 10,
      }),
    /retry backoff exceeds its durable limit/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, state_version FROM runs").get(), {
    state: "running",
    state_version: 2,
  });
  assert.deepEqual(observer.prepare("SELECT id, state FROM attempts").all(), [
    { id: "attempt-1", state: "running" },
  ]);
  assert.equal(observer.prepare("SELECT count(*) FROM run_transition_events").pluck().get(), 0);
  observer.close();
  await repository.close();
  fixture.close();
});

test("delivery receipt atomically records a redelivery as a decided duplicate", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-record-delivery-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  context.after(async () => {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const payload = { fixture: "redelivery" } as const;
  const payloadDigest = digestJson(payload);
  const first = repository.recordDelivery({
    id: "delivery-original",
    githubDeliveryId: "github-redelivery-1",
    installationId,
    repositoryId,
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 42,
    payload,
    payloadDigest,
    receivedAtMs: 1,
  });
  const second = repository.recordDelivery({
    id: "delivery-duplicate",
    githubDeliveryId: "github-redelivery-1",
    installationId,
    repositoryId,
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 42,
    payload,
    payloadDigest,
    receivedAtMs: 2,
  });
  assert.deepEqual(first, { disposition: "pending" });
  assert.deepEqual(second, {
    disposition: "duplicate",
    duplicateOfDeliveryId: "delivery-original",
  });
  const pending = repository.listPendingReviewDeliveries(10);
  assert.deepEqual(pending, [
    {
      id: "delivery-original",
      githubDeliveryId: "github-redelivery-1",
      installationId,
      repositoryId,
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 42,
      payload,
      payloadDigest,
      receivedAtMs: 1,
    },
  ]);
  assert.equal(Object.isFrozen(pending[0]), true);
  assert.equal(Object.isFrozen(pending[0]?.payload), true);
  assert.throws(() => repository.listPendingReviewDeliveries(0), /limit must be an integer/);
  const observer = new Database(path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT id, admission_state AS admissionState, disposition,
          duplicate_of_delivery_id AS duplicateOfDeliveryId
        FROM deliveries ORDER BY received_at_ms`,
      )
      .all(),
    [
      {
        id: "delivery-original",
        admissionState: "pending",
        disposition: null,
        duplicateOfDeliveryId: null,
      },
      {
        id: "delivery-duplicate",
        admissionState: "decided",
        disposition: "duplicate",
        duplicateOfDeliveryId: "delivery-original",
      },
    ],
  );
  observer.close();
});

test("command redelivery atomically repairs a route missing before a crash", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-command-route-recovery-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  context.after(async () => {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const payload = { fixture: "command-redelivery" } as const;
  const payloadDigest = digestJson(payload);
  const delivery = {
    githubDeliveryId: "github-command-redelivery",
    installationId,
    repositoryId,
    eventName: "issue_comment" as const,
    action: "created",
    subjectType: "pull_request" as const,
    subjectNumber: 42,
    actorId: "7",
    actorLogin: "maintainer",
    payload,
    payloadDigest,
  };
  repository.recordDelivery({ id: "command-original", ...delivery, receivedAtMs: 1 });
  repository.recordDelivery(
    { id: "command-duplicate", ...delivery, receivedAtMs: 2 },
    {
      id: "route-recovered",
      deliveryId: "command-duplicate",
      installationId,
      repositoryId,
      subjectType: "pull_request",
      subjectNumber: 42,
      commentId: "99",
      actorId: "7",
      actorLogin: "maintainer",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: 2,
    },
  );
  const observer = new Database(path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT delivery_id FROM command_routes").get(), {
    delivery_id: "command-original",
  });
  observer.close();
});

test("admission finalizes a pending delivery and creates its run atomically", async () => {
  const fixture = createPendingDeliveryDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  repository.decideDelivery({
    deliveryId: "delivery-pending",
    disposition: "admitted",
    run: admittedRun(),
  });
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare("SELECT admission_state, disposition, policy_hash, payload_json FROM deliveries")
      .get(),
    {
      admission_state: "decided",
      disposition: "admitted",
      policy_hash: digest("2"),
      payload_json: '{"retained":"digest_only"}',
    },
  );
  assert.deepEqual(observer.prepare("SELECT id, state, max_attempts FROM runs").get(), {
    id: "run-admitted",
    state: "queued",
    max_attempts: 2,
  });
  observer.close();
  await repository.close();
  fixture.close();
});

test("failed run creation rolls back the pending delivery decision", async () => {
  const fixture = createPendingDeliveryDatabase();
  const setup = new Database(fixture.path);
  setup.exec(`CREATE TRIGGER reject_admitted_run BEFORE INSERT ON runs
    BEGIN SELECT RAISE(ABORT, 'reject admitted run'); END`);
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  assert.throws(
    () =>
      repository.decideDelivery({
        deliveryId: "delivery-pending",
        disposition: "admitted",
        run: admittedRun(),
      }),
    /reject admitted run/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT admission_state, disposition FROM deliveries").get(), {
    admission_state: "pending",
    disposition: null,
  });
  assert.equal(observer.prepare("SELECT count(*) FROM runs").pluck().get(), 0);
  observer.close();
  await repository.close();
  fixture.close();
});

test("admission rejects conflicting delivery and run policy identities", async () => {
  const fixture = createPendingDeliveryDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const conflictingDecision = {
    deliveryId: "delivery-pending",
    disposition: "admitted",
    policyHash: digest("8"),
    run: admittedRun(),
  } as unknown as Parameters<typeof repository.decideDelivery>[0];
  assert.throws(
    () => repository.decideDelivery(conflictingDecision),
    /delivery policy conflicts with its run/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT admission_state, disposition FROM deliveries").get(), {
    admission_state: "pending",
    disposition: null,
  });
  assert.equal(observer.prepare("SELECT count(*) FROM runs").pluck().get(), 0);
  observer.close();
  await repository.close();
  fixture.close();
});

test("coalescing requires the same subject and an active surviving run", async () => {
  const fixture = createFixtureDatabase();
  const setup = new Database(fixture.path);
  const insertPending = setup.prepare(
    `INSERT INTO deliveries (
      id, github_delivery_id, installation_id, repository_id, event_name,
      subject_type, subject_number, payload_json, payload_digest,
      admission_state, received_at_ms
    ) VALUES (?, ?, ?, ?, 'pull_request', 'pull_request', ?, '{}', ?, 'pending', 2)`,
  );
  insertPending.run(
    "delivery-coalesced",
    "github-delivery-coalesced",
    installationId,
    repositoryId,
    42,
    digest("7"),
  );
  insertPending.run(
    "delivery-wrong-subject",
    "github-delivery-wrong-subject",
    installationId,
    repositoryId,
    43,
    digest("8"),
  );
  insertPending.run(
    "delivery-terminal-survivor",
    "github-delivery-terminal-survivor",
    installationId,
    repositoryId,
    42,
    digest("9"),
  );
  setup.close();
  const repository = await openCoordinatorRepository(fixture.path);
  repository.decideDelivery({
    deliveryId: "delivery-coalesced",
    disposition: "coalesced",
    survivingRunId: "run-1",
    policyHash: digest("2"),
  });
  assert.throws(
    () =>
      repository.decideDelivery({
        deliveryId: "delivery-wrong-subject",
        disposition: "coalesced",
        survivingRunId: "run-1",
        policyHash: digest("2"),
      }),
    /compatible active surviving run/,
  );
  assert.throws(
    () =>
      repository.decideDelivery({
        deliveryId: "delivery-terminal-survivor",
        disposition: "coalesced",
        survivingRunId: "run-1",
        policyHash: digest("8"),
      }),
    /policy conflicts with its surviving run/,
  );
  repository.transitionRun({
    eventId: "cancel-survivor",
    runId: "run-1",
    expectedState: "queued",
    expectedVersion: 0,
    to: "cancelled",
    reasonCode: "operator_cancelled",
    observation: targetObservation(),
    atMs: 10,
  });
  assert.throws(
    () =>
      repository.decideDelivery({
        deliveryId: "delivery-terminal-survivor",
        disposition: "coalesced",
        survivingRunId: "run-1",
        policyHash: digest("2"),
      }),
    /compatible active surviving run/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT disposition, surviving_run_id, policy_hash
        FROM deliveries WHERE id = 'delivery-coalesced'`,
      )
      .get(),
    {
      disposition: "coalesced",
      surviving_run_id: "run-1",
      policy_hash: digest("2"),
    },
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT id, admission_state FROM deliveries
        WHERE id IN ('delivery-wrong-subject', 'delivery-terminal-survivor') ORDER BY id`,
      )
      .all(),
    [
      { id: "delivery-terminal-survivor", admission_state: "pending" },
      { id: "delivery-wrong-subject", admission_state: "pending" },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("inference rejection records failure without a result", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new Error("engine unavailable");
    }),
    /engine unavailable/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        "SELECT state, failure_class, reason_code, result_digest FROM attempts WHERE id = 'attempt-1'",
      )
      .get(),
    {
      state: "failed",
      failure_class: "engine",
      reason_code: "inference_failed",
      result_digest: null,
    },
  );
  assert.equal(
    observer.prepare("SELECT result_digest FROM runs WHERE id = 'run-1'").pluck().get(),
    null,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("quota exhaustion before inference degrades the run with its exact reason", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError("repository quota exhausted", "budget_exhausted");
    }),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "budget_exhausted",
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "degraded",
    reason_code: "budget_exhausted",
  });
  assert.deepEqual(
    observer.prepare("SELECT state, failure_class, reason_code FROM attempts").get(),
    { state: "failed", failure_class: "engine", reason_code: "budget_exhausted" },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("engine failure keeps its exact code, diagnostic and measured usage on the attempt", async () => {
  const fixture = createFixtureDatabase({ maxAttempts: 1 });
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError("Codex process failed", "process_failed", 5000, "exit=1", {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
      });
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "failed",
    reason_code: "inference_failed",
  });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT reason_code, engine_failure_code, operator_diagnostic,
          provider_retry_after_ms, usage_json FROM attempts`,
      )
      .get(),
    {
      reason_code: "inference_failed",
      engine_failure_code: "process_failed",
      operator_diagnostic: "exit=1",
      provider_retry_after_ms: 5000,
      usage_json: '{"weightedTokens":0,"toolCalls":0,"costMicrounits":0}',
    },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("a docker call diagnostic reaches the attempt intact", async () => {
  const fixture = createFixtureDatabase({ maxAttempts: 1 });
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const diagnostic = "analysis container cleanup failed: status=none signal=sigterm code=etimedout";
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError(
        "Claude agentic workflow failed",
        "process_failed",
        null,
        diagnostic,
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(
    observer.prepare("SELECT operator_diagnostic FROM attempts").pluck().get(),
    diagnostic,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("attempt diagnostic is redacted to a bounded single-line allow-list", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError(
        "Codex process failed",
        "process_failed",
        null,
        `secret=topsecret\nexit=${"9".repeat(400)}`,
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const diagnostic = observer
    .prepare("SELECT operator_diagnostic FROM attempts")
    .pluck()
    .get() as string;
  observer.close();
  await repository.close();
  fixture.close();
  assert.ok(diagnostic.length <= 256);
  assert.doesNotMatch(diagnostic, /\n/u);
  assert.doesNotMatch(diagnostic, /topsecret/u);
});

test("invalid model output is recorded under its own terminal reason", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError("Codex emitted invalid JSONL", "invalid_output");
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "failed",
    reason_code: "invalid_model_output",
  });
  assert.equal(
    observer.prepare("SELECT engine_failure_code FROM attempts").pluck().get(),
    "invalid_output",
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("a coordinator failure names its diagnostic on the attempt", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new Error("review inference identity mismatch");
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const run = observer.prepare("SELECT id, state, reason_code FROM runs").get();
  const attempt = observer
    .prepare("SELECT engine_failure_code, operator_diagnostic FROM attempts")
    .get();
  observer.close();
  await repository.close();
  fixture.close();
  assert.deepEqual(run, { id: "run-1", state: "failed", reason_code: "inference_failed" });
  assert.deepEqual(attempt, {
    engine_failure_code: "coordinator_error",
    operator_diagnostic: "Error",
  });
});

// When a newer revision supersedes a run waiting for a model slot, the attempt must record the
// cancellation code.
test("a cancelled inference ends the run cancelled, not failed", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError("superseded by a newer pull request delivery", "cancelled");
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const run = observer.prepare("SELECT id, state, reason_code FROM runs").get();
  const attempt = observer
    .prepare("SELECT engine_failure_code, operator_diagnostic, usage_json FROM attempts")
    .get();
  observer.close();
  await repository.close();
  fixture.close();
  // The run records that execution was cancelled. The attempt records why.
  assert.deepEqual(run, { id: "run-1", state: "cancelled", reason_code: "execution_cancelled" });
  assert.deepEqual(attempt, {
    engine_failure_code: "cancelled",
    operator_diagnostic: "superseded by a newer pull request delivery",
    usage_json: null,
  });
});

test("a cancellation after inference started keeps its measured usage on the attempt", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const measuredUsage = { weightedTokens: 1234, toolCalls: 3, costMicrounits: 5 };
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError(
        "superseded by a newer pull request delivery",
        "cancelled",
        null,
        null,
        measuredUsage,
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "cancelled",
    reason_code: "execution_cancelled",
  });
  const attempt = observer
    .prepare("SELECT engine_failure_code AS code, usage_json AS usage FROM attempts")
    .get() as { code: string; usage: string };
  observer.close();
  await repository.close();
  fixture.close();
  assert.equal(attempt.code, "cancelled");
  assert.deepEqual(JSON.parse(attempt.usage), measuredUsage);
});

test("a rolled back terminalization leaves the run unterminated", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute({ ...executeCommand(), expectedVersion: 7 }, async () => ({
      resultDigest: digest("5"),
    })),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const state = observer.prepare("SELECT state FROM runs").pluck().get();
  observer.close();
  await repository.close();
  fixture.close();
  assert.equal(state, "queued");
});

test("a failure raised before the engine contract is named on the attempt", async () => {
  const fixture = createFixtureDatabase({ maxAttempts: 3 });
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  let calls = 0;
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      calls += 1;
      throw new Error("review inference identity mismatch");
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "failed",
    reason_code: "inference_failed",
  });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT reason_code, engine_failure_code, operator_diagnostic,
          provider_retry_after_ms FROM attempts`,
      )
      .get(),
    {
      reason_code: "inference_failed",
      engine_failure_code: "coordinator_error",
      operator_diagnostic: "Error",
      provider_retry_after_ms: null,
    },
  );
  observer.close();
  await repository.close();
  fixture.close();
  assert.equal(calls, 1, "naming the failure does not make it retryable");
});

test("a coordinator diagnostic carries the error class and never its message", async () => {
  const leaks = [
    "cannot read src/billing/secret-rates.ts near /srv/grom/state/grom.sqlite",
    String.raw`cannot read src\billing\Dockerfile`,
    "cannot open .env and .npmrc",
    "cannot open secret-rates.typescript",
    "missing manifest in acme-payroll-billing",
    'Unexpected token C, ..."verdict": "CHANGES_RE"... is not valid JSON',
    "rejected key AKIAIOSFODNN7EXAMPLE",
  ];
  for (const message of leaks) {
    const fixture = createFixtureDatabase();
    const repository = await openCoordinatorRepository(fixture.path);
    const coordinator = new InferenceCoordinator(repository, () => 10);
    await assert.rejects(
      coordinator.execute(executeCommand(), async () => {
        throw new TypeError(message);
      }),
    );
    const observer = new Database(fixture.path, { readonly: true });
    const diagnostic = observer
      .prepare("SELECT operator_diagnostic FROM attempts")
      .pluck()
      .get() as string;
    observer.close();
    await repository.close();
    fixture.close();
    assert.equal(diagnostic, "TypeError", `${message} -> ${diagnostic}`);
  }
});

test("a storage failure after a completed engine turn is not named a coordinator error", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const failingPersistence = new Proxy(repository, {
    get: (target, property) => {
      if (property === "completeAttempt") {
        return () => {
          throw new Error("disk is full");
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const coordinator = new InferenceCoordinator(failingPersistence, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => ({ resultDigest: digest("5") })),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT reason_code, engine_failure_code FROM attempts").get(),
    { reason_code: "result_persistence_failed", engine_failure_code: null },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("a free transient engine failure is retried in place with a fresh attempt identity", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  let now = 10;
  const coordinator = new InferenceCoordinator(repository, () => now, {
    wait: async (delayMs) => {
      now += delayMs;
    },
  });
  const attempts: { attemptId: string; attemptNumber: number }[] = [];
  const result = await coordinator.execute(executeCommand(), async (_input, _signal, attempt) => {
    attempts.push({ attemptId: attempt.attemptId, attemptNumber: attempt.attemptNumber });
    if (attempts.length === 1) {
      throw new EngineExecutionError("provider is busy", "rate_limited", null, "limit=rpm", {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
      });
    }
    return { resultDigest: digest("5") };
  });
  assert.equal(result.resultDigest, digest("5"));
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1]?.attemptNumber, 2);
  assert.notEqual(attempts[0]?.attemptId, attempts[1]?.attemptId);

  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT attempt_number, state FROM attempts ORDER BY attempt_number").all(),
    [
      { attempt_number: 1, state: "retryable_failed" },
      { attempt_number: 2, state: "completed" },
    ],
  );
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM run_transition_events WHERE event_kind = 'retry'")
      .pluck()
      .get(),
    1,
  );
  assert.equal(result.runVersion, 4);
  observer.close();
  await repository.close();
  fixture.close();
});

test("a free failure marked terminal by the engine is not retried", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10, {
    wait: async () => undefined,
  });
  let calls = 0;
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      calls += 1;
      throw new EngineExecutionError(
        "both providers are unavailable",
        "provider_unavailable",
        null,
        null,
        {
          weightedTokens: 0,
          toolCalls: 0,
          costMicrounits: 0,
          cacheWriteInputTokens: 0,
        },
        false,
      );
    }),
  );
  assert.equal(calls, 1);

  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM run_transition_events WHERE event_kind = 'retry'")
      .pluck()
      .get(),
    0,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("a paid or unmeasured retryable failure terminates with its exact reason", async () => {
  for (const failureCode of ["rate_limited", "transient_capacity"] as const) {
    for (const measuredUsage of [
      { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
      null,
    ] as const) {
      const fixture = createFixtureDatabase();
      const repository = await openCoordinatorRepository(fixture.path);
      const coordinator = new InferenceCoordinator(repository, () => 10, {
        wait: async () => undefined,
      });
      let calls = 0;
      await assert.rejects(
        coordinator.execute(executeCommand(), async () => {
          calls += 1;
          throw new EngineExecutionError(
            "provider is busy",
            failureCode,
            null,
            null,
            measuredUsage,
          );
        }),
      );
      assert.equal(calls, 1, "a possibly paid attempt is never repeated");
      const observer = new Database(fixture.path, { readonly: true });
      assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
        state: "degraded",
        reason_code: failureCode,
      });
      assert.equal(
        observer
          .prepare("SELECT COUNT(*) FROM run_transition_events WHERE event_kind = 'retry'")
          .pluck()
          .get(),
        0,
      );
      observer.close();
      await repository.close();
      fixture.close();
    }
  }
});

test("exhausting the attempt budget degrades the run and keeps the exact engine code", async () => {
  const fixture = createFixtureDatabase({ maxAttempts: 1 });
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10, {
    wait: async () => undefined,
  });
  let calls = 0;
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      calls += 1;
      throw new EngineExecutionError("Codex process failed", "process_failed", null, null, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
      });
    }),
  );
  assert.equal(calls, 1);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "failed",
    reason_code: "inference_failed",
  });
  assert.equal(
    observer.prepare("SELECT engine_failure_code FROM attempts").pluck().get(),
    "process_failed",
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("retry backoff never exceeds the durable per-run ceiling", async () => {
  const fixture = createFixtureDatabase({ maxRetryBackoffMs: 50 });
  const repository = await openCoordinatorRepository(fixture.path);
  let now = 10;
  const delays: number[] = [];
  const coordinator = new InferenceCoordinator(repository, () => now, {
    wait: async (delayMs) => {
      delays.push(delayMs);
      now += delayMs;
    },
  });
  let calls = 0;
  await coordinator.execute(executeCommand(), async () => {
    calls += 1;
    if (calls === 1) {
      throw new EngineExecutionError("slow down", "rate_limited", 600_000, null, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
      });
    }
    return { resultDigest: digest("5") };
  });
  assert.deepEqual(delays, [50]);
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(
    observer
      .prepare("SELECT provider_retry_after_ms FROM attempts WHERE attempt_number = 1")
      .pluck()
      .get(),
    600_000,
    "the provider hint is kept as diagnostics only",
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("coordinator schedules and claims a bounded transient retry", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  let now = 10;
  const coordinator = new InferenceCoordinator(repository, () => now);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new RetryableInferenceError("provider busy", "transient_provider", 20);
    }),
    /provider busy/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  const successor = observer
    .prepare("SELECT id, attempt_number FROM attempts WHERE run_id = 'run-1' AND state = 'queued'")
    .get() as { readonly id: string; readonly attempt_number: number };
  assert.equal(successor.attempt_number, 2);
  now = 20;
  await coordinator.execute(
    {
      claim: "retry",
      runId: "run-1",
      attemptId: successor.id,
      attemptNumber: 2,
      expectedVersion: 3,
      observation: targetObservation(),
      leaseOwner: "worker-retry",
      leaseExpiresAtMs: 100,
    },
    async () => ({ resultDigest: digest("5") }),
  );
  assert.deepEqual(
    observer
      .prepare("SELECT state, state_version, result_digest FROM runs WHERE id = 'run-1'")
      .get(),
    { state: "validating", state_version: 4, result_digest: digest("5") },
  );
  assert.deepEqual(
    observer.prepare("SELECT attempt_number, state FROM attempts ORDER BY attempt_number").all(),
    [
      { attempt_number: 1, state: "retryable_failed" },
      { attempt_number: 2, state: "completed" },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("rejected transient retry terminates the active run instead of stranding it", async () => {
  const fixture = createFixtureDatabase({ maxRetryBackoffMs: 5 });
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new RetryableInferenceError("provider busy", "transient_provider", 20);
    }),
    /retry was rejected and the run was failed/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "failed",
    reason_code: "inference_failed",
  });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM attempts").get(), {
    state: "failed",
    reason_code: "inference_failed",
  });
  assert.equal(observer.prepare("SELECT count(*) FROM run_transition_events").pluck().get(), 3);
  observer.close();
  await repository.close();
  fixture.close();
});

test("only one repository writer may own a database path in one process", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  await assert.rejects(openCoordinatorRepository(fixture.path), /already has a coordinator writer/);
  await repository.close();
  await (await openCoordinatorRepository(fixture.path)).close();
  fixture.close();
});

test("repository writer ownership does not require an external flock executable", () => {
  const fixture = createFixtureDatabase();
  const script = `
    import { openCoordinatorRepository } from ${JSON.stringify(new URL("./storage/sqlite-repository.js", import.meta.url).href)};
    const repository = await openCoordinatorRepository(${JSON.stringify(fixture.path)});
    await repository.close();
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: "" },
  });
  assert.equal(child.status, 0, child.stderr);
  fixture.close();
});

test("writer lease rejects a repository after ownership changes", async () => {
  const fixture = createFixtureDatabase();
  const oldRepository = await openCoordinatorRepository(fixture.path);
  const successor = new Database(fixture.path);
  successor
    .prepare("UPDATE coordinator_ownership SET owner_token = 'successor' WHERE singleton_id = 1")
    .run();
  assert.throws(
    () =>
      oldRepository.claimInitialAttempt({
        preparingEventId: "old-owner-preparing",
        runningEventId: "old-owner-running",
        attemptId: "attempt-old-owner",
        runId: "run-1",
        attemptNumber: 1,
        expectedVersion: 0,
        observation: targetObservation(),
        startedAtMs: 10,
      }),
    /writer lease is not owned/,
  );
  successor.close();
  await oldRepository.close();
  fixture.close();
});

test("a second process cannot own the same database through a symlink", async () => {
  const fixture = createFixtureDatabase();
  const alias = join(tmpdir(), `grom-database-alias-${process.pid}-${Date.now()}`);
  symlinkSync(fixture.path, alias);
  const repository = await openCoordinatorRepository(fixture.path);
  const script = `
    import { openCoordinatorRepository } from ${JSON.stringify(new URL("./storage/sqlite-repository.js", import.meta.url).href)};
    try {
      await (await openCoordinatorRepository(${JSON.stringify(alias)})).close();
      process.exit(0);
    } catch (error) {
      process.stderr.write(error instanceof Error ? error.message : String(error));
      process.exit(23);
    }
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
  });
  assert.equal(child.status, 23, child.stderr);
  assert.match(child.stderr, /already has a coordinator writer process/);
  await repository.close();
  unlinkSync(alias);
  fixture.close();
});

test("a database with a hardlink alias is rejected", async () => {
  const fixture = createFixtureDatabase();
  const alias = join(tmpdir(), `grom-database-hardlink-${process.pid}-${Date.now()}`);
  linkSync(fixture.path, alias);
  await assert.rejects(
    openCoordinatorRepository(fixture.path),
    /must not have filesystem hard links/,
  );
  unlinkSync(alias);
  fixture.close();
});

test("a dangling database symlink is rejected before SQLite opens it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-dangling-database-"));
  const alias = join(directory, "alias.sqlite");
  symlinkSync(join(directory, "missing.sqlite"), alias);
  await assert.rejects(openCoordinatorRepository(alias), /ENOENT/);
  rmSync(directory, { recursive: true, force: true });
});

test("a preexisting SQLite sidecar file does not admit two processes", async (t) => {
  const fixture = createFixtureDatabase();
  writeFileSync(`${fixture.path}.writer.lock`, "");
  const script = `
    import { openCoordinatorRepository } from ${JSON.stringify(new URL("./storage/sqlite-repository.js", import.meta.url).href)};
    try {
      const repository = await openCoordinatorRepository(${JSON.stringify(fixture.path)});
      process.stdout.write('LOCKED\\n');
      process.stdin.once('data', async () => { await repository.close(); process.exit(0); });
      process.stdin.resume();
    } catch (error) {
      process.stderr.write(error instanceof Error ? error.message : String(error));
      process.exit(23);
    }
  `;
  const children = [
    spawn(process.execPath, ["--input-type=module", "--eval", script], {
      stdio: ["pipe", "pipe", "pipe"],
    }),
    spawn(process.execPath, ["--input-type=module", "--eval", script], {
      stdio: ["pipe", "pipe", "pipe"],
    }),
  ];
  t.after(() => {
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
  const exits = children.map(
    (child) => once(child, "exit") as Promise<[number, NodeJS.Signals | null]>,
  );
  const winnerIndex = await withTimeout(
    Promise.race(
      children.map(async (child, index) => {
        await once(child.stdout, "data");
        return index;
      }),
    ),
    "neither coordinator acquired the writer lock",
  );
  const loserIndex = winnerIndex === 0 ? 1 : 0;
  const loserExit = exits[loserIndex];
  assert.ok(loserExit);
  assert.equal((await withTimeout(loserExit, "loser did not exit"))[0], 23);
  children[winnerIndex]?.stdin.end("CLOSE\n");
  const winnerExit = exits[winnerIndex];
  assert.ok(winnerExit);
  assert.equal((await withTimeout(winnerExit, "winner did not exit"))[0], 0);
  fixture.close();
});

test("writer ownership is released after a coordinator process crash", async (t) => {
  const fixture = createFixtureDatabase();
  const script = `
    import { openCoordinatorRepository } from ${JSON.stringify(new URL("./storage/sqlite-repository.js", import.meta.url).href)};
    await openCoordinatorRepository(${JSON.stringify(fixture.path)});
    process.stdout.write('LOCKED\\n');
    setInterval(() => {}, 60_000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  await withTimeout(once(child.stdout, "data"), "crash fixture did not acquire the writer lock");
  child.kill("SIGKILL");
  await withTimeout(once(child, "exit"), "crash fixture did not exit");
  let repository: Awaited<ReturnType<typeof openCoordinatorRepository>> | undefined;
  for (let attempt = 0; attempt < 100 && repository === undefined; attempt += 1) {
    try {
      repository = await openCoordinatorRepository(fixture.path);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("already has")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  assert.ok(repository, "writer lock was not released after process death");
  await repository.close();
  fixture.close();
});

test("cancellation during retry backoff resolves the successor in process", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const controller = new AbortController();
  const coordinator = new InferenceCoordinator(repository, () => 10, {
    wait: async (_delayMs, signal) => {
      controller.abort();
      assert.equal(signal.aborted, true);
    },
  });
  const failure = new EngineExecutionError("provider is busy", "rate_limited", null, null, {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
    cacheWriteInputTokens: 0,
  });
  let calls = 0;
  await assert.rejects(
    coordinator.execute(
      executeCommand(),
      async () => {
        calls += 1;
        throw failure;
      },
      controller.signal,
    ),
    (error: unknown) => error === failure,
  );
  assert.equal(calls, 1);

  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "cancelled",
    reason_code: "shutdown",
  });
  assert.deepEqual(
    observer.prepare("SELECT attempt_number, state FROM attempts ORDER BY attempt_number").all(),
    [
      { attempt_number: 1, state: "retryable_failed" },
      { attempt_number: 2, state: "cancelled" },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("a cancelled run schedules no successor at all", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const controller = new AbortController();
  controller.abort();
  const coordinator = new InferenceCoordinator(repository, () => 10, {
    wait: async () => undefined,
  });
  const failure = new EngineExecutionError("provider is busy", "rate_limited", null, null, {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
    cacheWriteInputTokens: 0,
  });
  await assert.rejects(
    coordinator.execute(
      executeCommand(),
      async () => {
        throw failure;
      },
      controller.signal,
    ),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT COUNT(*) FROM attempts").pluck().get(), 1);
  assert.deepEqual(observer.prepare("SELECT state FROM runs").get(), { state: "degraded" });
  observer.close();
  await repository.close();
  fixture.close();
});

test("cancellation between the backoff check and the claim resolves the successor", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const controller = new AbortController();
  let waited = false;
  const coordinator = new InferenceCoordinator(
    repository,
    () => {
      if (waited) controller.abort();
      return 10;
    },
    {
      wait: async () => {
        waited = true;
      },
    },
  );
  const failure = new EngineExecutionError("provider is busy", "rate_limited", null, null, {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
    cacheWriteInputTokens: 0,
  });
  let calls = 0;
  await assert.rejects(
    coordinator.execute(
      executeCommand(),
      async () => {
        calls += 1;
        throw failure;
      },
      controller.signal,
    ),
    (error: unknown) => error === failure,
  );
  assert.equal(calls, 1);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer.prepare("SELECT attempt_number, state FROM attempts ORDER BY attempt_number").all(),
    [
      { attempt_number: 1, state: "retryable_failed" },
      { attempt_number: 2, state: "cancelled" },
    ],
  );
  assert.deepEqual(observer.prepare("SELECT state FROM runs").get(), { state: "cancelled" });
  observer.close();
  await repository.close();
  fixture.close();
});

test("cancellation while the retry write waits its turn writes no successor", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const controller = new AbortController();
  let failed = false;
  const coordinator = new InferenceCoordinator(
    repository,
    () => {
      if (failed) controller.abort();
      return 10;
    },
    { wait: async () => undefined },
  );
  const failure = new EngineExecutionError("provider is busy", "rate_limited", null, null, {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
    cacheWriteInputTokens: 0,
  });
  await assert.rejects(
    coordinator.execute(
      executeCommand(),
      async () => {
        failed = true;
        throw failure;
      },
      controller.signal,
    ),
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT COUNT(*) FROM attempts").pluck().get(), 1);
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM run_transition_events WHERE event_kind = 'retry'")
      .pluck()
      .get(),
    0,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("an opaque secret-shaped run never reaches durable diagnostics", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  const token = `sk${"A1b2C3d4".repeat(6)}`;
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError(
        "provider rejected the call",
        "invalid_output",
        null,
        `auth failed for ${token} at /srv/private/repo`,
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const diagnostic = String(
    observer.prepare("SELECT operator_diagnostic FROM attempts").pluck().get(),
  );
  assert.equal(diagnostic.includes(token), false);
  assert.match(diagnostic, /\(opaque\)/);
  observer.close();
  await repository.close();
  fixture.close();
});

// The quota probe supplies arbitrary provider stderr as diagnostics. The sanitizer must make it
// safe for the SQLite CHECK constraint.
test("free-form provider output survives the durable diagnostic alphabet", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError(
        "quota probe failed",
        "provider_unavailable",
        null,
        "quota probe outcome=completed exit=3 detail: ERROR \u0007codex_login::auth::manager: \u00abfault\u00bb " +
          `refresh_token_reused token=${"A1b2C3d4".repeat(6)} at /operator/codex-home/auth.json`,
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const diagnostic = String(
    observer.prepare("SELECT operator_diagnostic FROM attempts").pluck().get(),
  );
  assert.doesNotMatch(diagnostic, /[^ A-Za-z0-9_=.:;/,()-]/u);
  assert.ok(diagnostic.length <= 256);
  assert.equal(diagnostic.includes("auth.json"), false);
  assert.match(diagnostic, /outcome=completed exit=3 detail: ERROR codex_login::auth::manager: /u);
  assert.match(diagnostic, /refresh_token_reused token=\(value\)/u);
  observer.close();
  await repository.close();
  fixture.close();
});

test("short secret-shaped assignments and private paths never reach durable diagnostics", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw new EngineExecutionError(
        "provider rejected the call",
        "invalid_output",
        null,
        "token=abc123 at /srv/private/repo failed with status 401",
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const diagnostic = String(
    observer.prepare("SELECT operator_diagnostic FROM attempts").pluck().get(),
  );
  assert.equal(diagnostic.includes("abc123"), false);
  assert.equal(diagnostic.includes("/srv/private/repo"), false);
  assert.match(diagnostic, /status 401/);
  observer.close();
  await repository.close();
  fixture.close();
});

test("a coded coordinator failure names its cause without carrying the message", async () => {
  const fixture = createFixtureDatabase();
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      throw codedError(
        "specification_authority_stale",
        "specification publication authority is stale",
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const attempt = observer
    .prepare("SELECT engine_failure_code, operator_diagnostic FROM attempts")
    .get();
  observer.close();
  await repository.close();
  fixture.close();
  assert.deepEqual(attempt, {
    engine_failure_code: "coordinator_error",
    operator_diagnostic: "Error:specification_authority_stale",
  });
  assert.equal(
    runFailureReasonCode(
      codedError("specification_authority_stale", "specification publication authority is stale"),
    ),
    "specification_authority_stale",
  );
});

test("invalid output without diagnostics records the error message on the attempt", async () => {
  const fixture = createFixtureDatabase({ maxAttempts: 1 });
  const repository = await openCoordinatorRepository(fixture.path);
  const coordinator = new InferenceCoordinator(repository, () => 10);
  await assert.rejects(
    coordinator.execute(executeCommand(), async () => {
      // Contract validation can throw invalid_output without operatorDiagnostic. The attempt still
      // needs an error message to explain the failure.
      throw new EngineExecutionError(
        "engine result tool trace does not match usage",
        "invalid_output",
      );
    }),
  );
  const observer = new Database(fixture.path, { readonly: true });
  const diagnostic = String(
    observer.prepare("SELECT operator_diagnostic FROM attempts").pluck().get(),
  );
  observer.close();
  await repository.close();
  fixture.close();
  assert.match(diagnostic, /tool trace does not match usage/u);
});
