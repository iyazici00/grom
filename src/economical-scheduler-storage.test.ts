import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { digestJson } from "./engines/contract.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

test("durable scheduler bounds automatic bursts and manual commands shorten settle time", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-scheduler-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    const record = (
      id: string,
      receivedAtMs: number,
      eventName: "pull_request" | "issue_comment",
    ) =>
      repository.recordDelivery({
        id,
        githubDeliveryId: `github-${id}`,
        installationId: "10",
        repositoryId: "20",
        eventName,
        action: eventName === "pull_request" ? "synchronize" : "created",
        subjectNumber: 42,
        subjectType: "pull_request",
        actorId: "30",
        actorLogin: "operator",
        payload: {},
        payloadDigest: digestJson({}),
        receivedAtMs,
      });
    record("automatic-1", 100, "pull_request");
    let batch = repository.upsertAdmissionBatch({
      proposedBatchId: "batch-1",
      eventId: "event-1",
      deliveryIds: ["automatic-1"],
      selectedDeliveryId: "automatic-1",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 100,
    });
    assert.equal(batch.quietDeadlineAtMs, 30_100);
    assert.equal(batch.hardDeadlineAtMs, 120_100);

    record("automatic-2", 1_000, "pull_request");
    batch = repository.upsertAdmissionBatch({
      proposedBatchId: "ignored-new-id",
      eventId: "event-2",
      deliveryIds: ["automatic-1", "automatic-2"],
      selectedDeliveryId: "automatic-2",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 1_000,
    });
    assert.equal(batch.id, "batch-1");
    assert.equal(batch.size, 2);
    assert.equal(batch.quietDeadlineAtMs, 31_000);
    assert.equal(batch.hardDeadlineAtMs, 120_100);

    record("manual-1", 2_000, "issue_comment");
    batch = repository.upsertAdmissionBatch({
      proposedBatchId: "ignored-manual-id",
      eventId: "event-3",
      deliveryIds: ["automatic-1", "automatic-2", "manual-1"],
      selectedDeliveryId: "manual-1",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 2_000,
    });
    assert.equal(batch.triggerKind, "manual");
    assert.equal(batch.selectedDeliveryId, "manual-1");
    assert.equal(batch.quietDeadlineAtMs, 4_000);
    assert.equal(batch.size, 3);
  } finally {
    await repository.close();
  }
  const database = new Database(path, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          "SELECT event, action, item_count AS itemCount FROM admission_events ORDER BY sequence",
        )
        .all(),
      [
        { event: "batch.opened", action: "admission.queued", itemCount: 1 },
        { event: "batch.extended", action: "admission.queued", itemCount: 2 },
        { event: "batch.extended", action: "manual.flush_pending", itemCount: 3 },
      ],
    );
    assert.deepEqual(database.pragma("quick_check"), [{ quick_check: "ok" }]);
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("sticky assignment is replaced when its provider is unavailable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-sticky-rebind-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const configurationHash = digestJson({ routing: "weighted" });
  const command = (
    proposedProvider: "codex" | "claude",
    overrides: {
      readonly rebindWhenUnavailable?: boolean;
      readonly eligibleProviders?: readonly ("codex" | "claude")[];
      readonly subjectNumber?: number;
      readonly atMs?: number;
    } = {},
  ) => ({
    installationId: "10",
    repositoryId: "20",
    workflow: "pull_request_review" as const,
    subjectType: "pull_request" as const,
    subjectNumber: overrides.subjectNumber ?? 7,
    routingMode: "weighted" as const,
    proposedProvider,
    configurationHash,
    routingWeights: { codex: 0, claude: 100 },
    rebindWhenUnavailable: overrides.rebindWhenUnavailable ?? true,
    eligibleProviders: overrides.eligibleProviders ?? (["claude"] as const),
    atMs: overrides.atMs ?? 100,
  });
  try {
    assert.equal(
      repository.getOrCreateProviderAssignment({
        ...command("codex"),
        routingWeights: { codex: 100, claude: 0 },
        eligibleProviders: ["codex"],
      }),
      "codex",
    );
    // With reassignment disabled, the subject intentionally keeps its unavailable provider.
    assert.equal(
      repository.getOrCreateProviderAssignment(command("claude", { rebindWhenUnavailable: false })),
      "codex",
    );
    assert.equal(repository.getOrCreateProviderAssignment(command("claude")), "claude");
    // Reassignment updates both the provider and the policy that selected it.
    assert.equal(repository.getOrCreateProviderAssignment(command("claude")), "claude");

    // The provider remains in the policy and its quota is exhausted until the next reset.
    assert.equal(
      repository.getOrCreateProviderAssignment({
        ...command("codex", { subjectNumber: 8 }),
        routingWeights: { codex: 100, claude: 0 },
        eligibleProviders: ["codex", "claude"],
      }),
      "codex",
    );
    repository.recordQuotaObservation({
      id: "quota-codex-limit",
      invocationId: "invocation-1",
      runId: "run-1",
      installationId: "10",
      repositoryId: "20",
      workflow: "pull_request_review",
      provider: "codex",
      phase: "before",
      visibility: "readable",
      usedPercent: 100,
      resetsAtMs: 5_000,
      limitReached: true,
      reasonCode: null,
      observedAtMs: 200,
    });
    assert.equal(
      repository.getOrCreateProviderAssignment(
        command("claude", { subjectNumber: 8, eligibleProviders: ["codex", "claude"] }),
      ),
      "claude",
    );
    // A quota record stops blocking admission after its window resets.
    assert.equal(
      repository.getOrCreateProviderAssignment({
        ...command("codex", { subjectNumber: 8, eligibleProviders: ["codex", "claude"] }),
        atMs: 6_000,
      }),
      "claude",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an assignment from an older configuration does not fail the current run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-stale-assignment-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const sticky = digestJson({ routing: "weighted", sticky: true });
  const unsticky = digestJson({ routing: "weighted", sticky: false });
  const reserve = (id: string, provider: "codex" | "claude", configurationHash: string) =>
    repository.reserveModelInvocation({
      id,
      runId: null,
      installationId: "10",
      repositoryId: "20",
      workflow: "issue_triage",
      subjectType: "issue",
      subjectNumber: 77,
      configurationHash,
      routingMode: "weighted",
      routingWeights: { codex: 0, claude: 100 },
      provider,
      model: provider === "codex" ? "gpt-5.6-terra" : "claude-sonnet-4-6",
      effort: "medium",
      quotaVisibility: "unreadable",
      windowMs: 1_000,
      repositoryLimit: 10,
      instanceLimit: 10,
      atMs: 10,
    });
  const assignedProvider = () =>
    repository.getOrCreateProviderAssignment({
      installationId: "10",
      repositoryId: "20",
      workflow: "issue_triage",
      subjectType: "issue",
      subjectNumber: 77,
      routingMode: "weighted",
      proposedProvider: "codex",
      configurationHash: sticky,
      routingWeights: { codex: 100, claude: 0 },
      rebindWhenUnavailable: false,
      eligibleProviders: ["codex", "claude"] as const,
      atMs: 10,
    });
  try {
    assert.equal(reserve("codex-1", "codex", sticky).admitted, true);
    // Different providers under the same configuration indicate a coordinator error.
    assert.throws(() => reserve("claude-same-config", "claude", sticky), /sticky routing/u);
    // Disabling stickiness or removing weights changes the configuration and lets the run replace
    // the assignment.
    assert.equal(reserve("claude-1", "claude", unsticky).admitted, true);
    assert.equal(assignedProvider(), "claude");
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("provider assignment is sticky and unreadable quota is isolated by provider", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-provider-quota-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  const configurationHash = digestJson({ routing: "weighted" });
  const reviewAssignment = {
    installationId: "10",
    repositoryId: "20",
    workflow: "pull_request_review" as const,
    subjectType: "pull_request" as const,
    subjectNumber: 42,
    routingMode: "weighted" as const,
    proposedProvider: "codex" as const,
    configurationHash,
    routingWeights: { codex: 50, claude: 50 },
    rebindWhenUnavailable: false,
    eligibleProviders: ["codex", "claude"] as const,
    atMs: 9,
  };
  const reserve = (
    id: string,
    provider: "codex" | "claude",
    subjectNumber: number,
    workflow: "issue_triage" | "issue_specification" = "issue_triage",
    executionStartedAtMs: number | null | undefined = undefined,
  ) =>
    repository.reserveModelInvocation({
      id,
      runId: null,
      installationId: "10",
      repositoryId: "20",
      workflow,
      subjectType: "issue",
      subjectNumber,
      configurationHash,
      routingMode: "weighted",
      provider,
      model: provider === "codex" ? "gpt-5.6-terra" : "claude-sonnet-4-6",
      effort: "medium",
      quotaVisibility: "unreadable",
      windowMs: 1_000,
      repositoryLimit: 1,
      instanceLimit: 1,
      ...(executionStartedAtMs === undefined ? {} : { executionStartedAtMs }),
      atMs: 10,
    });
  try {
    assert.equal(repository.getOrCreateProviderAssignment(reviewAssignment), "codex");
    assert.equal(
      repository.getOrCreateProviderAssignment({
        ...reviewAssignment,
        proposedProvider: "claude",
        atMs: 10,
      }),
      "codex",
    );
    assert.deepEqual(reserve("codex-preflight", "codex", 1, "issue_triage", null), {
      admitted: true,
    });
    repository.failModelInvocation({
      id: "codex-preflight",
      failureCode: "provider_unavailable",
      cancelled: false,
      usage: { weightedTokens: 0, toolCalls: 0, costMicrounits: 0 },
      atMs: 11,
    });
    assert.deepEqual(reserve("codex-1", "codex", 1), { admitted: true });
    assert.deepEqual(reserve("codex-2", "codex", 2), {
      admitted: false,
      reason: "repository_quota_exhausted",
    });
    assert.equal(reserve("claude-1", "claude", 3, "issue_specification").admitted, true);
    assert.throws(() => reserve("sticky-conflict", "claude", 1), /sticky routing/);
    const completeTrace = (toolTrace: readonly unknown[], toolTraceDigest: string) =>
      repository.completeModelInvocation({
        id: "claude-1",
        usage: { weightedTokens: 1, toolCalls: toolTrace.length, costMicrounits: 0 },
        responseDigest: digestJson({ ok: false }),
        toolTrace,
        toolTraceDigest,
        atMs: 19,
      });
    assert.throws(
      () => completeTrace([], digestJson([{ unexpected: true }])),
      /tool trace digest mismatch/u,
    );
    const unjournaledTrace = [{ tool: "repo_read" }];
    assert.throws(
      () => completeTrace(unjournaledTrace, digestJson(unjournaledTrace)),
      /aggregate trace disagrees with durable journal/u,
    );
    repository.completeModelInvocation({
      id: "claude-1",
      usage: {
        weightedTokens: 30,
        toolCalls: 0,
        costMicrounits: 0,
        uncachedInputTokens: 10,
        cacheReadInputTokens: 5,
        cacheWriteInputTokens: 3,
        outputTokens: 12,
        reasoningTokens: 2,
        ttftMs: 40,
        providerDurationMs: 80,
        wallDurationMs: 100,
        promptChars: 1_000,
        stablePrefixChars: 400,
      },
      responseDigest: digestJson({ ok: true }),
      toolTraceDigest: digestJson([]),
      toolTrace: [],
      analysisCondition: "complete",
      atMs: 20,
    });
  } finally {
    await repository.close();
  }
  const database = new Database(path, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          `SELECT provider, usage_version AS usageVersion, ttft_ms AS ttftMs,
            stable_prefix_chars AS stablePrefixChars, tool_trace_digest AS toolTraceDigest,
            tool_trace_json AS toolTraceJson,
            evidence_observations_json AS evidenceObservationsJson,
            analysis_condition AS analysisCondition FROM model_invocations
            WHERE id = 'claude-1'`,
        )
        .get(),
      {
        provider: "claude",
        usageVersion: 2,
        ttftMs: 40,
        stablePrefixChars: 400,
        toolTraceDigest: digestJson([]),
        toolTraceJson: null,
        evidenceObservationsJson: null,
        analysisCondition: "complete",
      },
    );
    assert.equal(
      database.prepare("SELECT COUNT(*) FROM engine_provider_assignments").pluck().get(),
      4,
    );
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed measured usage persists the same version as completed usage", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-failed-usage-version-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  const configurationHash = digestJson({ routing: "fixed" });
  const reserve = (id: string, subjectNumber: number) =>
    repository.reserveModelInvocation({
      id,
      runId: null,
      installationId: "10",
      repositoryId: "20",
      workflow: "issue_triage",
      subjectType: "issue",
      subjectNumber,
      configurationHash,
      routingMode: "fixed",
      provider: "codex",
      model: "gpt-5.6-terra",
      effort: "medium",
      quotaVisibility: "readable",
      windowMs: 1_000,
      repositoryLimit: 10,
      instanceLimit: 10,
      atMs: 10,
    });
  try {
    assert.deepEqual(reserve("legacy-failed", 1), { admitted: true });
    repository.failModelInvocation({
      id: "legacy-failed",
      failureCode: "provider_unavailable",
      cancelled: false,
      usage: { weightedTokens: 0, toolCalls: 0, costMicrounits: 0 },
      atMs: 11,
    });
    assert.deepEqual(reserve("current-failed", 2), { admitted: true });
    repository.failModelInvocation({
      id: "current-failed",
      failureCode: "process_failed",
      cancelled: false,
      usage: {
        weightedTokens: 1,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 1,
      },
      atMs: 12,
    });
    assert.deepEqual(reserve("current-cancelled", 3), { admitted: true });
    repository.failModelInvocation({
      id: "current-cancelled",
      failureCode: "cancelled",
      cancelled: true,
      usage: {
        weightedTokens: 1,
        toolCalls: 0,
        costMicrounits: 0,
        outputTokens: 1,
      },
      atMs: 13,
    });
    assert.deepEqual(reserve("unavailable-failed", 4), { admitted: true });
    repository.failModelInvocation({
      id: "unavailable-failed",
      failureCode: "process_failed",
      cancelled: false,
      atMs: 14,
    });
  } finally {
    await repository.close();
  }
  const database = new Database(path, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          `SELECT id, usage_status AS usageStatus, usage_version AS usageVersion,
          usage_json AS usageJson FROM model_invocations ORDER BY reserved_at_ms, id`,
        )
        .all(),
      [
        {
          id: "current-cancelled",
          usageStatus: "measured",
          usageVersion: 2,
          usageJson: JSON.stringify({
            weightedTokens: 1,
            toolCalls: 0,
            costMicrounits: 0,
            outputTokens: 1,
          }),
        },
        {
          id: "current-failed",
          usageStatus: "measured",
          usageVersion: 2,
          usageJson: JSON.stringify({
            weightedTokens: 1,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 1,
          }),
        },
        {
          id: "legacy-failed",
          usageStatus: "measured",
          usageVersion: 1,
          usageJson: JSON.stringify({ weightedTokens: 0, toolCalls: 0, costMicrounits: 0 }),
        },
        {
          id: "unavailable-failed",
          usageStatus: "unavailable",
          usageVersion: 1,
          usageJson: null,
        },
      ],
    );
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ready Issue analysis replays idempotently after a crash before specification admission", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-issue-analysis-replay-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    repository.recordDelivery({
      id: "delivery-triage-v2",
      githubDeliveryId: "github-delivery-triage-v2",
      installationId: "10",
      repositoryId: "20",
      eventName: "issues",
      action: "opened",
      subjectNumber: 42,
      subjectType: "issue",
      payload: {},
      payloadDigest: digestJson({}),
      receivedAtMs: 1,
    });
    const payload = {
      schema_version: "issue-analysis.v1",
      disposition: "ready_for_specification",
      title: "Ready analysis",
      summary: "The issue is ready.",
      direction: [],
      evidence_refs: [],
      unknowns: [],
      metadata: { labels: [] },
    } as const;
    const body = "# Ready analysis";
    const command = {
      id: "run-triage-v2:issue-analysis",
      deliveryId: "delivery-triage-v2",
      runId: "run-triage-v2",
      installationId: "10",
      repositoryId: "20",
      issueNumber: 42,
      baseSha: "a".repeat(40),
      targetRevisionDigest: digestJson({ revision: 1 }),
      policyHash: digestJson({ policy: 1 }),
      configurationHash: digestJson({ configuration: 1 }),
      disposition: "ready_for_specification" as const,
      specificationRequired: true,
      duplicateEvidence: [],
      duplicateEvidenceRetrievedAtMs: 1,
      payload,
      body,
      bodyDigest: digestJson(body),
      responseDigest: digestJson(payload),
      invocationId: "run-triage-v2:invocation:1",
      weightedTokens: 0,
      toolCalls: 0,
      atMs: 2,
    };
    repository.saveIssueAnalysisResult(command);
    assert.doesNotThrow(() => repository.saveIssueAnalysisResult(command));
    assert.throws(
      () => repository.saveIssueAnalysisResult({ ...command, weightedTokens: 1 }),
      /idempotency conflict/,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup resumes accepted Issue output without repeating provider inference", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-accepted-issue-output-recovery-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    const deliveryId = "delivery-accepted-output";
    const batchId = "batch-accepted-output";
    const runId = "run-accepted-output";
    const attemptId = `${runId}:attempt:1`;
    const invocationId = `${runId}:invocation:1`;
    const baseSha = "a".repeat(40);
    const policyHash = digestJson({ policy: 1 });
    const configurationHash = digestJson({ configuration: 1 });
    const targetRevisionDigest = digestJson({ revision: 1 });
    const output = {
      schema_version: "issue-analysis.v1",
      disposition: "no_action",
      title: "No change required",
      summary: "The current behavior already satisfies the request.",
      direction: [],
      evidence_refs: ["src/live-issue-triage-processor.ts"],
      unknowns: [],
      metadata: { labels: [] },
    } as const;
    repository.recordDelivery({
      id: deliveryId,
      githubDeliveryId: "github-delivery-accepted-output",
      installationId: "10",
      repositoryId: "20",
      eventName: "issues",
      action: "opened",
      subjectNumber: 42,
      subjectType: "issue",
      payload: {},
      payloadDigest: digestJson({}),
      receivedAtMs: 1,
    });
    repository.upsertAdmissionBatch({
      proposedBatchId: batchId,
      eventId: `${batchId}:opened`,
      deliveryIds: [deliveryId],
      selectedDeliveryId: deliveryId,
      workflow: "issue_triage",
      debounceMs: 1,
      maxDebounceMs: 1,
      manualSettleMs: 1,
      atMs: 1,
    });
    repository.admitSubjectBatch({
      admissionBatchId: batchId,
      deliveryId,
      coalescedDeliveryIds: [],
      debounceKey: "triage:10:20:42",
      supersedeReason: "stale_base",
      atMs: 2,
      run: {
        id: runId,
        workflow: "issue_triage",
        baseSha,
        headSha: null,
        mergeBaseSha: null,
        policyHash,
        configurationHash,
        idempotencyKey: "triage:10:20:42",
        budgets: {},
        maxAttempts: 1,
        maxRetryBackoffMs: 0,
        contextManifestDigest: digestJson({ context: 1 }),
        targetRevisionDigest,
        availableAtMs: 2,
        createdAtMs: 2,
      },
    });
    const observation = {
      baseSha,
      headSha: null,
      mergeBaseSha: null,
      policyHash,
      targetEligible: true,
    } as const;
    repository.claimInitialAttempt({
      preparingEventId: `${runId}:preparing`,
      runningEventId: `${runId}:running`,
      attemptId,
      runId,
      attemptNumber: 1,
      expectedVersion: 0,
      observation,
      startedAtMs: 3,
    });
    assert.deepEqual(
      repository.reserveModelInvocation({
        id: invocationId,
        runId,
        installationId: "10",
        repositoryId: "20",
        workflow: "issue_triage",
        outputContractVersion: "issue-analysis.v1",
        subjectType: "issue",
        subjectNumber: 42,
        configurationHash,
        provider: "codex",
        model: "gpt-5.6-terra",
        effort: "high",
        attemptId,
        quotaVisibility: "readable",
        windowMs: 86_400_000,
        repositoryLimit: 10,
        instanceLimit: 10,
        atMs: 4,
      }),
      { admitted: true },
    );
    const webObservation = {
      runId,
      headSha: baseSha,
      evidenceId: "tool:web-open-1",
      provenanceClass: "inference",
      source: "https://nodejs.org/docs/latest-v24.x/api/",
      contentDigest: digestJson("Node.js 24"),
      support: "supports",
      retrievedAtMs: 5,
      verifierId: "grom-repository-tool-broker",
      verifierVersion: "1",
      web: {
        kind: "open",
        url: "https://nodejs.org/docs/latest-v24.x/api/",
        finalUrl: "https://nodejs.org/docs/latest-v24.x/api/",
        title: "Node.js 24 API",
      },
    } as const;
    const shellObservation = {
      runId,
      headSha: baseSha,
      evidenceId: "tool:shell-1",
      provenanceClass: "local_experiment",
      source: `repo_shell:${digestJson("rg -n digestJson src")}`,
      contentDigest: digestJson("shell output"),
      support: "supports",
      retrievedAtMs: 5,
      verifierId: "grom-repository-tool-broker",
      verifierVersion: "1",
    } as const;
    const toolTrace = [
      {
        ordinal: 1,
        callId: "web-open-1",
        tool: "web_open",
        argumentsDigest: digestJson({ url: webObservation.source }),
        responseDigest: digestJson("response"),
        success: true,
        observation: webObservation,
      },
      {
        ordinal: 2,
        callId: "shell-1",
        tool: "repo_shell",
        argumentsDigest: digestJson({ command: "rg -n digestJson src" }),
        responseDigest: digestJson("shell response"),
        success: true,
        observation: shellObservation,
      },
      {
        ordinal: 9,
        callId: "finding-1",
        tool: "submit_finding",
        argumentsDigest: digestJson({ local_id: "f-1" }),
        responseDigest: digestJson("Finding f-1 is recorded."),
        success: true,
      },
    ] as const;
    repository.appendModelInvocationToolEvent({
      version: "agentic-tool-event.v1",
      invocationId,
      runId,
      headSha: baseSha,
      ordinal: 1,
      callId: "web-open-1",
      tool: "web_open",
      argumentsDigest: toolTrace[0].argumentsDigest,
      responseDigest: toolTrace[0].responseDigest,
      success: true,
      observation: webObservation,
      observationDigest: digestJson(webObservation),
      startedAtMs: 4,
      finishedAtMs: 5,
    });
    repository.appendModelInvocationToolEvent({
      version: "agentic-tool-event.v1",
      invocationId,
      runId,
      headSha: baseSha,
      ordinal: 9,
      callId: "finding-1",
      tool: "submit_finding",
      argumentsDigest: digestJson({ local_id: "f-1" }),
      responseDigest: digestJson("Finding f-1 is recorded."),
      success: true,
      startedAtMs: 9,
      finishedAtMs: 10,
    });
    const shellEvent = {
      version: "agentic-tool-event.v1",
      invocationId,
      runId,
      headSha: baseSha,
      ordinal: 2,
      callId: "shell-1",
      tool: "repo_shell",
      argumentsDigest: toolTrace[1].argumentsDigest,
      visibleArguments: { command: "rg -n digestJson src" },
      responseDigest: toolTrace[1].responseDigest,
      success: true,
      observation: shellObservation,
      observationDigest: digestJson(shellObservation),
      startedAtMs: 5,
      finishedAtMs: 6,
    } as const;
    repository.appendModelInvocationToolEvent(shellEvent);
    repository.appendModelInvocationToolEvent(shellEvent);
    // The application rejects structurally valid but unregistered names. The contract registry owns
    // the list of names.
    assert.throws(
      () =>
        repository.appendModelInvocationToolEvent({
          ...shellEvent,
          ordinal: 3,
          callId: "future-1",
          tool: "future_tool" as never,
        }),
      /names an unregistered tool: future_tool/u,
    );
    assert.throws(
      () =>
        repository.appendModelInvocationToolEvent({
          ...shellEvent,
          visibleArguments: { command: "different" },
        }),
      /conflicts with durable journal/u,
    );
    assert.throws(
      () =>
        repository.completeModelInvocation({
          id: invocationId,
          usage: { weightedTokens: 100, toolCalls: 1, costMicrounits: 0 },
          responseDigest: digestJson(output),
          toolTrace: [],
          toolTraceDigest: digestJson([]),
          acceptedOutput: output,
          atMs: 5,
        }),
      /aggregate trace disagrees with durable journal/u,
    );
    repository.completeModelInvocation({
      id: invocationId,
      usage: { weightedTokens: 100, toolCalls: 2, costMicrounits: 0 },
      responseDigest: digestJson(output),
      toolTrace,
      toolTraceDigest: digestJson(toolTrace),
      acceptedOutput: output,
      atMs: 6,
    });

    assert.deepEqual(repository.reconcileInterruptedModelRuns(7), []);
    assert.deepEqual(
      repository.listPendingIssueDeliveries(10, "oldest").map(({ id }) => id),
      [],
      "a run that already reached an accepted output resumes with publication rather than a new run",
    );
    assert.deepEqual(repository.getAcceptedIssueAnalysisOutput(runId), {
      invocationId,
      responseDigest: digestJson(output),
      usage: { weightedTokens: 100, toolCalls: 2, costMicrounits: 0 },
      payload: output,
      toolTrace,
    });
    assert.deepEqual(
      repository.listRecoverableIssueAnalysisDeliveries().map((delivery) => ({
        id: delivery.id,
        admissionBatchId: delivery.admissionBatchId,
      })),
      [{ id: deliveryId, admissionBatchId: batchId }],
    );
    const database = new Database(join(directory, "grom.sqlite"));
    try {
      assert.deepEqual(
        database.prepare("SELECT state, state_version AS stateVersion FROM runs").get(),
        { state: "validating", stateVersion: 3 },
      );
      assert.deepEqual(database.prepare("SELECT state FROM attempts").get(), {
        state: "completed",
      });
      assert.deepEqual(
        database
          .prepare(
            `SELECT tool, visible_arguments_json AS visibleArgumentsJson
            FROM model_invocation_tool_events ORDER BY ordinal`,
          )
          .all(),
        [
          { tool: "web_open", visibleArgumentsJson: null },
          { tool: "repo_shell", visibleArgumentsJson: '{"command":"rg -n digestJson src"}' },
          { tool: "submit_finding", visibleArgumentsJson: null },
        ],
      );
      database
        .prepare(
          "UPDATE model_invocation_tool_events SET observation_digest = ? WHERE observation_json IS NOT NULL",
        )
        .run(digestJson("corrupt"));
    } finally {
      database.close();
    }
    assert.throws(
      () => repository.getAcceptedIssueAnalysisOutput(runId),
      /tool observation digest mismatch/u,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a run interrupted by restart reaches a terminal state without a new delivery", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-interrupted-terminal-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    const deliveryId = "delivery-interrupted";
    const batchId = "batch-interrupted";
    const runId = "run-interrupted";
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const mergeBaseSha = "c".repeat(40);
    const policyHash = digestJson({ policy: 1 });
    const payload = { action: "synchronize", number: 42 };
    repository.recordDelivery({
      id: deliveryId,
      githubDeliveryId: "github-delivery-interrupted",
      installationId: "10",
      repositoryId: "20",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 42,
      subjectType: "pull_request",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    });
    repository.upsertAdmissionBatch({
      proposedBatchId: batchId,
      eventId: `${batchId}:opened`,
      deliveryIds: [deliveryId],
      selectedDeliveryId: deliveryId,
      workflow: "pull_request_review",
      debounceMs: 1,
      maxDebounceMs: 1,
      manualSettleMs: 1,
      atMs: 1,
    });
    repository.admitSubjectBatch({
      admissionBatchId: batchId,
      deliveryId,
      coalescedDeliveryIds: [],
      debounceKey: "review:10:20:42",
      supersedeReason: "stale_head",
      atMs: 2,
      run: {
        id: runId,
        workflow: "pull_request_review",
        baseSha,
        headSha,
        mergeBaseSha,
        policyHash,
        configurationHash: digestJson({ configuration: 1 }),
        idempotencyKey: `review:10:20:42:${headSha}`,
        budgets: {},
        maxAttempts: 1,
        maxRetryBackoffMs: 0,
        contextManifestDigest: digestJson({ context: 1 }),
        availableAtMs: 2,
        createdAtMs: 2,
      },
    });
    repository.claimInitialAttempt({
      preparingEventId: `${runId}:preparing`,
      runningEventId: `${runId}:running`,
      attemptId: `${runId}:attempt:1`,
      runId,
      attemptNumber: 1,
      expectedVersion: 0,
      observation: { baseSha, headSha, mergeBaseSha, policyHash, targetEligible: true },
      startedAtMs: 3,
    });

    const recovered = repository.reconcileInterruptedModelRuns(20);
    assert.deepEqual(recovered, [
      {
        runId,
        installationId: "10",
        repositoryId: "20",
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: 42,
        commandDeliveryId: null,
        reasonCode: "shutdown",
        outcome: "failed",
      },
    ]);
    assert.deepEqual(
      repository.listPendingReviewDeliveries(10, "oldest"),
      [],
      "restart does not mint any new deliveries",
    );
    assert.deepEqual(
      repository.reconcileInterruptedModelRuns(21),
      [],
      "a second consecutive restart finds no live run and starts no chain",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed status planning rolls back batch and delivery terminalization", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-atomic-failure-status-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    repository.recordDelivery({
      id: "delivery-atomic-failure",
      githubDeliveryId: "github-delivery-atomic-failure",
      installationId: "10",
      repositoryId: "20",
      eventName: "pull_request",
      action: "opened",
      subjectNumber: 42,
      subjectType: "pull_request",
      payload: {},
      payloadDigest: digestJson({}),
      receivedAtMs: 1,
    });
    repository.upsertAdmissionBatch({
      proposedBatchId: "batch-atomic-failure",
      eventId: "batch-atomic-failure:opened",
      deliveryIds: ["delivery-atomic-failure"],
      selectedDeliveryId: "delivery-atomic-failure",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 1,
    });

    assert.throws(
      () =>
        repository.failAdmissionBatchAndPlanRunStatusComment({
          batch: {
            batchId: "batch-atomic-failure",
            eventId: "batch-atomic-failure:failed",
            reasonCode: "invalid_context",
            atMs: 2,
          },
          status: {
            installationId: "10",
            repositoryId: "20",
            subjectType: "pull_request",
            subjectNumber: 42,
            runId: "run-atomic-failure",
            failureReason: "invalid_context",
            usageStatus: "not_started",
            bodyDigest: "invalid-digest",
            leaseOwner: "test",
            leaseToken: "test-token",
            leaseExpiresAtMs: 62_000,
            atMs: 2,
          },
        }),
      /plan is invalid/,
    );

    const database = new Database(join(directory, "grom.sqlite"), { readonly: true });
    try {
      assert.deepEqual(
        database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
        { state: "open", reason: null },
      );
      assert.deepEqual(
        database.prepare("SELECT admission_state AS state, disposition FROM deliveries").get(),
        { state: "pending", disposition: null },
      );
      assert.equal(database.prepare("SELECT count(*) FROM run_status_comments").pluck().get(), 0);
    } finally {
      database.close();
    }
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("run status publication is durable and canonical", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-feedback-status-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    const bodyDigest = digestJson({ status: "failed" });
    const planned = repository.planRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "subject" },
      runId: "run-1",
      failureReason: "provider_unavailable",
      usageStatus: "not_started",
      bodyDigest,
      leaseOwner: "worker-1",
      leaseToken: "token-1",
      leaseExpiresAtMs: 1_200,
      atMs: 200,
    });
    assert.equal(planned.mutationAttempts, 1);
    assert.throws(
      () =>
        repository.planRunStatusComment({
          installationId: "10",
          repositoryId: "20",
          subjectType: "pull_request",
          subjectNumber: 42,
          identity: { kind: "subject" },
          runId: "run-racing",
          failureReason: "provider_unavailable",
          usageStatus: "not_started",
          bodyDigest,
          leaseOwner: "worker-racing",
          leaseToken: "token-racing",
          leaseExpiresAtMs: 1_200,
          atMs: 201,
        }),
      /active lease/,
    );
    repository.completeRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "subject" },
      runId: "run-1",
      bodyDigest,
      githubCommentId: "2001",
      leaseOwner: "worker-1",
      leaseToken: "token-1",
      atMs: 201,
    });
    const replacementDigest = digestJson({ status: "timeout" });
    const replacement = repository.planRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "subject" },
      runId: "run-2",
      failureReason: "timeout",
      usageStatus: "not_started",
      bodyDigest: replacementDigest,
      leaseOwner: "worker-2",
      leaseToken: "token-2",
      leaseExpiresAtMs: 1_300,
      atMs: 300,
    });
    assert.equal(replacement.githubCommentId, "2001");
    assert.equal(replacement.mutationAttempts, 1);
    repository.completeRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "subject" },
      runId: "run-2",
      bodyDigest: replacementDigest,
      githubCommentId: "2001",
      leaseOwner: "worker-2",
      leaseToken: "token-2",
      atMs: 301,
    });
    const receipt = {
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "command", deliveryId: "delivery-1" },
      runId: "request-delivery-1",
      failureReason: "revision_already_reviewed",
      outcome: "reused",
      usageStatus: "not_started",
      bodyDigest: digestJson({ status: "reused" }),
      leaseOwner: "worker-3",
      leaseToken: "token-3",
      leaseExpiresAtMs: 1_400,
      atMs: 400,
    } as const;
    assert.equal(repository.planRunStatusComment(receipt).githubCommentId, null);
    repository.completeRunStatusComment({
      ...receipt,
      githubCommentId: "2002",
      atMs: 401,
    });
    const republished = repository.planRunStatusComment({ ...receipt, atMs: 500 });
    assert.equal(republished.state, "active");
    assert.equal(republished.githubCommentId, "2002");
    const database = new Database(path, { readonly: true });
    try {
      assert.deepEqual(
        database
          .prepare(
            `SELECT event, reason_code AS reasonCode, mutation_attempts AS mutationAttempts
            FROM run_status_comment_events ORDER BY sequence`,
          )
          .all(),
        [
          { event: "planned", reasonCode: "provider_unavailable", mutationAttempts: 1 },
          { event: "active", reasonCode: "published", mutationAttempts: 0 },
          { event: "planned", reasonCode: "timeout", mutationAttempts: 1 },
          { event: "active", reasonCode: "published", mutationAttempts: 0 },
          { event: "planned", reasonCode: "revision_already_reviewed", mutationAttempts: 1 },
          { event: "active", reasonCode: "published", mutationAttempts: 0 },
        ],
      );
    } finally {
      database.close();
    }
  } finally {
    await repository.close();
  }
  const database = new Database(path, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          `SELECT status_key AS statusKey, state, run_id AS runId,
            github_comment_id AS githubCommentId, mutation_attempts AS mutationAttempts
          FROM run_status_comments ORDER BY status_key`,
        )
        .all(),
      [
        {
          statusKey: "command:delivery-1",
          state: "active",
          runId: "request-delivery-1",
          githubCommentId: "2002",
          mutationAttempts: 1,
        },
        {
          statusKey: "subject",
          state: "active",
          runId: "run-2",
          githubCommentId: "2001",
          mutationAttempts: 1,
        },
      ],
    );
    assert.deepEqual(database.pragma("quick_check"), [{ quick_check: "ok" }]);
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("new coordinator ownership reclaims interrupted status-comment leases", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-status-lease-recovery-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    const bodyDigest = digestJson({ status: "failed" });
    repository.planRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "subject" },
      runId: "run-interrupted",
      failureReason: "provider_unavailable",
      usageStatus: "not_started",
      bodyDigest,
      leaseOwner: "dead-worker",
      leaseToken: "dead-token",
      leaseExpiresAtMs: 10_000,
      atMs: 100,
    });
    assert.deepEqual(repository.reclaimInterruptedMutationLeases(200), {
      publicationOutbox: 0,
      runStatusComments: 1,
    });
    const replacement = repository.planRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "subject" },
      runId: "run-recovered",
      failureReason: "provider_unavailable",
      usageStatus: "not_started",
      bodyDigest,
      leaseOwner: "new-worker",
      leaseToken: "new-token",
      leaseExpiresAtMs: 10_200,
      atMs: 200,
    });
    assert.equal(replacement.mutationAttempts, 1);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed open batch terminalizes every linked pending delivery without retry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-failed-open-batch-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    for (const [id, receivedAtMs] of [
      ["delivery-1", 100],
      ["delivery-2", 101],
    ] as const) {
      repository.recordDelivery({
        id,
        githubDeliveryId: `github-${id}`,
        installationId: "10",
        repositoryId: "20",
        eventName: "pull_request",
        action: "synchronize",
        subjectNumber: 42,
        subjectType: "pull_request",
        payload: { id },
        payloadDigest: digestJson({ id }),
        receivedAtMs,
      });
    }
    const batch = repository.upsertAdmissionBatch({
      proposedBatchId: "batch-failed",
      eventId: "batch-failed:opened",
      deliveryIds: ["delivery-1", "delivery-2"],
      selectedDeliveryId: "delivery-2",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 101,
    });
    assert.equal(
      repository.failOpenAdmissionBatch({
        batchId: batch.id,
        eventId: "batch-failed:terminal",
        reasonCode: "internal_error",
        atMs: 102,
      }),
      true,
    );
    assert.equal(
      repository.failOpenAdmissionBatch({
        batchId: batch.id,
        eventId: "batch-failed:terminal-again",
        reasonCode: "internal_error",
        atMs: 103,
      }),
      false,
    );
  } finally {
    await repository.close();
  }
  const database = new Database(path, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          "SELECT admission_state, disposition, reason_code AS reasonCode FROM deliveries ORDER BY id",
        )
        .all(),
      [
        { admission_state: "decided", disposition: "ignored", reasonCode: "internal_error" },
        { admission_state: "decided", disposition: "ignored", reasonCode: "internal_error" },
      ],
    );
    assert.deepEqual(
      database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
      { state: "terminal", reason: "internal_error" },
    );
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("subject batch loading never splits a burst at the global pending page boundary", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-scheduler-page-boundary-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    for (let index = 1; index <= 1_001; index += 1) {
      const payload = { index };
      repository.recordDelivery({
        id: `delivery-${String(index)}`,
        githubDeliveryId: `github-delivery-${String(index)}`,
        installationId: "10",
        repositoryId: "20",
        eventName: "pull_request",
        action: "synchronize",
        subjectNumber: 42,
        subjectType: "pull_request",
        payload,
        payloadDigest: digestJson(payload),
        receivedAtMs: index,
      });
    }
    assert.equal(repository.listPendingReviewDeliveries(1_000).length, 1_000);
    const subject = repository.listPendingReviewSubjectDeliveries({
      installationId: "10",
      repositoryId: "20",
      subjectNumber: 42,
    });
    assert.equal(subject.length, 1_001);
    assert.equal(subject[0]?.id, "delivery-1001");
    const batch = repository.upsertAdmissionBatch({
      proposedBatchId: "batch-1001",
      eventId: "event-1001",
      deliveryIds: subject.map(({ id }) => id),
      selectedDeliveryId: subject[0]?.id ?? "missing-subject-delivery",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 1_001,
    });
    assert.equal(batch.size, 1_001);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the latest Issue analysis disposition wins over the earlier one", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-analysis-latest-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    const subject = { installationId: "10", repositoryId: "20", issueNumber: 42 } as const;
    const save = (
      suffix: string,
      disposition: "needs_clarification" | "ready_for_specification",
      atMs: number,
    ) => {
      repository.recordDelivery({
        id: `delivery-latest-${suffix}`,
        githubDeliveryId: `github-delivery-latest-${suffix}`,
        ...subject,
        eventName: "issues",
        action: "opened",
        subjectNumber: subject.issueNumber,
        subjectType: "issue",
        payload: {},
        payloadDigest: digestJson({}),
        receivedAtMs: atMs,
      });
      const payload = {
        schema_version: "issue-analysis.v1",
        disposition,
        title: "Analysis",
        summary: "Current disposition.",
        direction: [],
        evidence_refs: [],
        unknowns: [],
        metadata: { labels: [] },
      } as const;
      const body = `# ${disposition}`;
      repository.saveIssueAnalysisResult({
        id: `run-latest-${suffix}:issue-analysis`,
        deliveryId: `delivery-latest-${suffix}`,
        runId: `run-latest-${suffix}`,
        ...subject,
        baseSha: "a".repeat(40),
        targetRevisionDigest: digestJson({ suffix }),
        policyHash: digestJson({ policy: 1 }),
        configurationHash: digestJson({ configuration: 1 }),
        disposition,
        specificationRequired: disposition === "ready_for_specification",
        duplicateEvidence: [],
        duplicateEvidenceRetrievedAtMs: atMs,
        payload,
        body,
        bodyDigest: digestJson(body),
        responseDigest: digestJson(payload),
        invocationId: `run-latest-${suffix}:invocation:1`,
        weightedTokens: 0,
        toolCalls: 0,
        atMs,
      });
    };
    save("first", "needs_clarification", 2);
    assert.equal(repository.getCurrentIssueAnalysisDisposition(subject), "needs_clarification");
    save("second", "ready_for_specification", 3);
    assert.equal(repository.getCurrentIssueAnalysisDisposition(subject), "ready_for_specification");
    assert.equal(
      repository.getCurrentIssueAnalysisDisposition({ ...subject, issueNumber: 43 }),
      null,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("writing the same admission event twice is safe and the attempt increments the invocation count", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-admission-idempotent-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    repository.recordDelivery({
      id: "delivery-rerun",
      githubDeliveryId: "github-delivery-rerun",
      installationId: "10",
      repositoryId: "20",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 133,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload: {},
      payloadDigest: digestJson({}),
      receivedAtMs: 100,
    });
    const batch = repository.upsertAdmissionBatch({
      proposedBatchId: "batch-rerun",
      eventId: "event-rerun",
      deliveryIds: ["delivery-rerun"],
      selectedDeliveryId: "delivery-rerun",
      workflow: "issue_triage",
      debounceMs: 0,
      maxDebounceMs: 120_000,
      manualSettleMs: 0,
      atMs: 100,
    });
    const phaseEvent = {
      id: "live-triage-delivery-rerun:phase:context",
      batchId: batch.id,
      deliveryId: "delivery-rerun",
      installationId: "10",
      repositoryId: "20",
      workflow: "issue_triage" as const,
      subjectType: "issue" as const,
      subjectNumber: 133,
      event: "phase.completed",
      action: "measured",
      phase: "context",
      durationMs: 5,
      occurredAtMs: 200,
    };
    repository.recordAdmissionEvent(phaseEvent);
    // When the base changes during inference, readmission can write the same phase ID again. This
    // must not trigger SQLITE_CONSTRAINT.
    repository.recordAdmissionEvent({ ...phaseEvent, occurredAtMs: 400 });
    assert.equal(repository.countRunModelInvocations("live-triage-delivery-rerun"), 0);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function seedReviewRun(
  repository: Awaited<ReturnType<typeof openCoordinatorRepository>>,
  suffix: string,
  subjectNumber: number,
  options: {
    readonly eventName?: "issue_comment" | "pull_request";
    readonly headSha?: string;
    readonly atMs?: number;
  } = {},
): Promise<{ readonly deliveryId: string; readonly runId: string; readonly runVersion: number }> {
  const eventName = options.eventName ?? "issue_comment";
  const atMs = options.atMs ?? 2;
  const deliveryId = `delivery-${suffix}`;
  const batchId = `batch-${suffix}`;
  const runId = `live-review-${suffix}`;
  const baseSha = "a".repeat(40);
  const headSha = options.headSha ?? "b".repeat(40);
  const mergeBaseSha = "c".repeat(40);
  const policyHash = digestJson({ policy: 1 });
  const payload =
    eventName === "issue_comment"
      ? { action: "created", comment: { id: 900, body: "/grom review" } }
      : { action: "synchronize", pull_request: { number: subjectNumber, head: { sha: headSha } } };
  repository.recordDelivery({
    id: deliveryId,
    githubDeliveryId: `github-${deliveryId}`,
    installationId: "10",
    repositoryId: "20",
    eventName,
    action: eventName === "issue_comment" ? "created" : "synchronize",
    subjectNumber,
    subjectType: "pull_request",
    actorId: "30",
    actorLogin: "operator",
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: atMs - 1,
  });
  repository.upsertAdmissionBatch({
    proposedBatchId: batchId,
    eventId: `${batchId}:opened`,
    deliveryIds: [deliveryId],
    selectedDeliveryId: deliveryId,
    workflow: "pull_request_review",
    debounceMs: 1,
    maxDebounceMs: 1,
    manualSettleMs: 1,
    atMs: atMs - 1,
  });
  repository.admitSubjectBatch({
    admissionBatchId: batchId,
    deliveryId,
    coalescedDeliveryIds: [],
    debounceKey: `review:10:20:${String(subjectNumber)}`,
    supersedeReason: "stale_head",
    atMs,
    run: {
      id: runId,
      workflow: "pull_request_review",
      baseSha,
      headSha,
      mergeBaseSha,
      policyHash,
      configurationHash: digestJson({ configuration: 1 }),
      idempotencyKey: `review:10:20:${String(subjectNumber)}:${headSha}`,
      budgets: {},
      maxAttempts: 1,
      maxRetryBackoffMs: 0,
      contextManifestDigest: digestJson({ context: 1 }),
      availableAtMs: atMs,
      createdAtMs: atMs,
    },
  });
  const claimed = repository.claimInitialAttempt({
    preparingEventId: `${runId}:preparing`,
    runningEventId: `${runId}:running`,
    attemptId: `${runId}:attempt:1`,
    runId,
    attemptNumber: 1,
    expectedVersion: 0,
    observation: { baseSha, headSha, mergeBaseSha, policyHash, targetEligible: true },
    startedAtMs: atMs + 1,
  });
  return { deliveryId, runId, runVersion: claimed.runVersion };
}

test("cancelling an interrupted run retains its command and schedules the status atomically", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-interrupted-command-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    const running = await seedReviewRun(repository, "running", 42);
    const validating = await seedReviewRun(repository, "validating", 43);
    repository.completeAttempt({
      eventId: `${validating.runId}:result`,
      attemptId: `${validating.runId}:attempt:1`,
      runId: validating.runId,
      expectedVersion: validating.runVersion,
      observation: {
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        mergeBaseSha: "c".repeat(40),
        policyHash: digestJson({ policy: 1 }),
        targetEligible: true,
      },
      resultDigest: digestJson({ result: 1 }),
      finishedAtMs: 4,
    });
    const recovered = repository.reconcileInterruptedModelRuns(20, (run, atMs) => ({
      installationId: run.installationId,
      repositoryId: run.repositoryId,
      subjectType: run.subjectType,
      subjectNumber: run.subjectNumber,
      identity:
        run.commandDeliveryId === null
          ? { kind: "subject" }
          : { kind: "command", deliveryId: run.commandDeliveryId },
      runId: run.runId,
      failureReason: "shutdown",
      outcome: "failed",
      body: `shutdown ${run.runId}`,
      usageStatus: "unavailable_after_cancel",
      bodyDigest: digestJson({ shutdown: run.runId }),
      leaseOwner: "startup",
      leaseToken: `token-${run.runId}`,
      leaseExpiresAtMs: atMs + 1,
      atMs,
    }));
    assert.deepEqual(
      recovered.map(({ runId, commandDeliveryId }) => ({ runId, commandDeliveryId })),
      [
        { runId: running.runId, commandDeliveryId: running.deliveryId },
        { runId: validating.runId, commandDeliveryId: validating.deliveryId },
      ],
    );
    const database = new Database(path, { readonly: true });
    try {
      assert.deepEqual(
        database
          .prepare(
            `SELECT status_key AS statusKey, state, run_id AS runId
            FROM run_status_comments ORDER BY run_id`,
          )
          .all(),
        [
          { statusKey: `command:${running.deliveryId}`, state: "planned", runId: running.runId },
          {
            statusKey: `command:${validating.deliveryId}`,
            state: "planned",
            runId: validating.runId,
          },
        ],
      );
      assert.deepEqual(
        database.prepare("SELECT DISTINCT state, reason_code AS reason FROM runs").all(),
        [{ state: "cancelled", reason: "shutdown" }],
      );
    } finally {
      database.close();
    }
    assert.deepEqual(repository.reconcileInterruptedModelRuns(21), []);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the command receipt and terminal delivery state are recorded in one transaction", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-atomic-receipt-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  try {
    const record = (id: string) =>
      repository.recordDelivery({
        id,
        githubDeliveryId: `github-${id}`,
        installationId: "10",
        repositoryId: "20",
        eventName: "issue_comment",
        action: "created",
        subjectNumber: 42,
        subjectType: "pull_request",
        actorId: "30",
        actorLogin: "operator",
        payload: {},
        payloadDigest: digestJson({}),
        receivedAtMs: 1,
      });
    record("delivery-receipt");
    record("delivery-receipt-coalesced");
    repository.upsertAdmissionBatch({
      proposedBatchId: "batch-receipt",
      eventId: "batch-receipt:opened",
      deliveryIds: ["delivery-receipt", "delivery-receipt-coalesced"],
      selectedDeliveryId: "delivery-receipt",
      workflow: "pull_request_review",
      debounceMs: 30_000,
      maxDebounceMs: 120_000,
      manualSettleMs: 2_000,
      atMs: 1,
    });
    const status = {
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "command", deliveryId: "delivery-receipt" },
      runId: "request-delivery-receipt",
      failureReason: "revision_already_reviewed",
      outcome: "reused",
      usageStatus: "not_started",
      bodyDigest: digestJson({ receipt: 1 }),
      leaseOwner: "worker",
      leaseToken: "token",
      leaseExpiresAtMs: 62_000,
      atMs: 2,
    } as const;
    const batch = {
      batchId: "batch-receipt",
      eventId: "batch-receipt:reused",
      reasonCode: "revision_already_reviewed",
      atMs: 2,
    };
    const deliveries = ["delivery-receipt-coalesced", "delivery-receipt"].map((deliveryId) => ({
      deliveryId,
      disposition: "ignored" as const,
      reasonCode: "revision_already_reviewed",
    }));
    assert.throws(
      () =>
        repository.terminalizeCommandAndPlanRunStatusComment({
          batch,
          deliveries,
          status: { ...status, bodyDigest: "invalid-digest" },
        }),
      /plan is invalid/,
    );
    const observer = new Database(path, { readonly: true });
    try {
      assert.deepEqual(
        observer.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
        { state: "open", reason: null },
      );
      assert.deepEqual(
        observer.prepare("SELECT DISTINCT admission_state AS state FROM deliveries").all(),
        [{ state: "pending" }],
      );
      assert.equal(observer.prepare("SELECT count(*) FROM run_status_comments").pluck().get(), 0);
      const planned = repository.terminalizeCommandAndPlanRunStatusComment({
        batch,
        deliveries,
        status,
      });
      assert.equal(planned.state, "planned");
      assert.deepEqual(
        observer.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
        { state: "terminal", reason: "revision_already_reviewed" },
      );
      assert.deepEqual(observer.prepare("SELECT DISTINCT disposition FROM deliveries").all(), [
        { disposition: "ignored" },
      ]);
      assert.equal(
        observer.prepare("SELECT status_key FROM run_status_comments").pluck().get(),
        "command:delivery-receipt",
      );
      record("delivery-receipt-solo");
      repository.terminalizeCommandAndPlanRunStatusComment({
        deliveries: [
          {
            deliveryId: "delivery-receipt-solo",
            disposition: "ignored",
            reasonCode: "target_ineligible",
          },
        ],
        status: {
          ...status,
          identity: { kind: "command", deliveryId: "delivery-receipt-solo" },
          runId: "request-delivery-receipt-solo",
          failureReason: "target_ineligible",
          outcome: "rejected",
          bodyDigest: digestJson({ receipt: 2 }),
        },
      });
      assert.deepEqual(
        observer
          .prepare("SELECT disposition FROM deliveries WHERE id = 'delivery-receipt-solo'")
          .get(),
        { disposition: "ignored" },
      );
      assert.equal(observer.prepare("SELECT count(*) FROM run_status_comments").pluck().get(), 2);
    } finally {
      observer.close();
    }
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function recordingPlan(planned: string[]) {
  return (
    run: {
      readonly runId: string;
      readonly reasonCode: string;
      readonly outcome: "failed" | "cancelled";
      readonly commandDeliveryId: string | null;
    },
    atMs: number,
  ) => {
    planned.push(`${run.runId}:${run.reasonCode}:${run.outcome}`);
    return {
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request" as const,
      subjectNumber: 44,
      identity:
        run.commandDeliveryId === null
          ? { kind: "subject" as const }
          : { kind: "command" as const, deliveryId: run.commandDeliveryId },
      runId: run.runId,
      failureReason: run.reasonCode,
      outcome: run.outcome,
      body: `${run.outcome} ${run.runId}`,
      usageStatus: "not_started" as const,
      bodyDigest: digestJson({ [run.outcome]: run.runId }),
      leaseOwner: "recovery",
      leaseToken: `token-${run.runId}`,
      leaseExpiresAtMs: atMs + 1,
      atMs,
    };
  };
}

test("superseding a command run schedules its cancellation receipt in the same transaction", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-superseded-command-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    const command = await seedReviewRun(repository, "command", 44);
    const automatic = await seedReviewRun(repository, "automatic", 45, {
      eventName: "pull_request",
    });
    const planned: string[] = [];
    const plan = recordingPlan(planned);
    const terminate = (subjectNumber: number) =>
      repository.terminateSubjectRuns(
        {
          installationId: "10",
          repositoryId: "20",
          subjectType: "pull_request",
          subjectNumber,
          reason: "stale_head",
          atMs: 20,
        },
        plan,
      );
    assert.deepEqual(terminate(44), [command.runId]);
    assert.deepEqual(planned, [`${command.runId}:stale_head:cancelled`]);
    const receipt = repository.getRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 44,
      identity: { kind: "command", deliveryId: command.deliveryId },
    });
    assert.equal(receipt?.state, "planned");
    assert.equal(receipt?.outcome, "cancelled");
    assert.deepEqual(terminate(45), [automatic.runId]);
    assert.equal(planned.length, 1);
    assert.deepEqual(terminate(44), []);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only the current holder can extend an unexpired status lease", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-status-lease-extend-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    const coordinates = {
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 42,
      identity: { kind: "command", deliveryId: "delivery-lease" },
    } as const;
    repository.planRunStatusComment({
      ...coordinates,
      runId: "run-lease",
      failureReason: "provider_unavailable",
      usageStatus: "not_started",
      bodyDigest: digestJson({ status: "failed" }),
      leaseOwner: "worker-1",
      leaseToken: "token-1",
      leaseExpiresAtMs: 1_200,
      atMs: 200,
    });
    const extend = (leaseToken: string, leaseExpiresAtMs: number, atMs: number) =>
      repository.extendRunStatusCommentLease({
        ...coordinates,
        runId: "run-lease",
        leaseOwner: "worker-1",
        leaseToken,
        leaseExpiresAtMs,
        atMs,
      });
    assert.equal(extend("token-2", 5_000, 1_100), false);
    assert.equal(extend("token-1", 5_000, 1_100), true);
    assert.equal(repository.getRunStatusComment(coordinates)?.leaseExpiresAtMs, 5_000);
    assert.equal(extend("token-1", 9_000, 5_000), false);
    assert.equal(repository.getRunStatusComment(coordinates)?.leaseExpiresAtMs, 5_000);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
