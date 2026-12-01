import assert from "node:assert/strict";
import test from "node:test";
import { ModelConcurrencyGate, type ModelSlotRequest } from "../model-concurrency.js";
import {
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  type TriageEngineRequest,
  triageContractVersion,
  triageSchemaId,
} from "./contract.js";
import { executeEngineInModelSlot } from "./model-slot.js";

const digest = (character: string): string => `sha256:${character.repeat(64)}`;

const reviewRequest: ModelSlotRequest = {
  globalLimit: 1,
  scope: "review",
  scopeLimit: 1,
  workflow: "pull_request_review",
};

function triageRequest(deadlineAtMs: number): TriageEngineRequest {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    invocationId: "run-triage-7:invocation:1",
    runId: "run-triage-7",
    attemptId: "run-triage-7:attempt:1",
    attemptNumber: 1,
    idempotencyKey: "triage:10001:20002:7:aaaa:run-triage-7",
    installationId: "10001",
    repository: { id: "20002", owner: "acme", name: "service" },
    issueNumber: 7,
    baseSha: "a".repeat(40),
    policyHash: digest("1"),
    configurationHash: digest("2"),
    contextManifestDigest: digest("3"),
    contextManifest: { schema_version: "context-manifest.v4", sources: [] },
    prompt: { content: "Triage the exact pinned issue.", digest: digest("4") },
    snapshot: { kind: "read_only_checkout", path: "/workspace/read-only/run-triage-7" },
    requestedEngine: {
      adapterId: "fixture",
      model: "deterministic-fixture",
      credentialMode: "none",
    },
    budgets: {
      deadlineAtMs,
      maxOutputBytes: 100_000,
      maxWeightedTokens: 10_000,
      maxCostMicrounits: 1_000_000,
    },
  };
}

class RecordingEngine implements EngineAdapter<TriageEngineRequest> {
  observedDeadlines: number[] = [];
  readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "fixture",
    adapterVersion: "1.0.0",
    model: "deterministic-fixture",
    credentialMode: "none",
    quotaVisibility: "not_applicable" as const,
    workflows: ["issue_triage"] as const,
    outputSchemaIds: [triageSchemaId] as const,
    requiredEnvironmentNames: [] as const,
  };

  async execute(request: TriageEngineRequest): Promise<EngineAdapterResult> {
    this.observedDeadlines.push(request.budgets.deadlineAtMs);
    const rawOutput = { schema_version: "triage.v1" };
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "issue_triage",
      outputContractVersion: triageContractVersion,
      outputSchemaId: triageSchemaId,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
      },
      usage: { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
      responseDigest: digestJson(rawOutput),
      rawOutput,
    };
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// Starting a triage timeout before slot admission can exhaust its entire window behind a long
// review, before it sends a token.
test("a queued inference measures its window from the model slot, not from the queue", async () => {
  const gate = new ModelConcurrencyGate();
  const engine = new RecordingEngine();
  let clock = 1_000;
  const now = (): number => clock;
  const controller = new AbortController();
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = gate.runScoped(reviewRequest, controller.signal, async () => {
    await held;
  });
  await settle();

  const queued = executeEngineInModelSlot({
    engine,
    request: triageRequest(1_500),
    windowMs: 500,
    signal: controller.signal,
    now,
    slot: { gate, limit: 1, scope: "triage", scopeLimit: 1, workflow: "issue_triage" },
  });
  await settle();
  clock = 9_000;
  release?.();
  await holder;
  await queued;

  assert.deepEqual(engine.observedDeadlines, [9_500]);
});

test("an inference that takes the slot at once keeps its full window", async () => {
  const engine = new RecordingEngine();
  await executeEngineInModelSlot({
    engine,
    request: triageRequest(1_500),
    windowMs: 500,
    signal: new AbortController().signal,
    now: () => 1_000,
  });
  assert.deepEqual(engine.observedDeadlines, [1_500]);
});

// Cancellation while queued must retain its cause so the operator can distinguish it from a
// timeout.
test("aborting while queued never reports the wait as an expired deadline", async () => {
  const gate = new ModelConcurrencyGate();
  const engine = new RecordingEngine();
  const controller = new AbortController();
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = gate.runScoped(reviewRequest, new AbortController().signal, async () => {
    await held;
  });
  await settle();

  const queued = executeEngineInModelSlot({
    engine,
    request: triageRequest(1_500),
    windowMs: 500,
    signal: controller.signal,
    now: () => 1_000,
    slot: { gate, limit: 1, scope: "triage", scopeLimit: 1, workflow: "issue_triage" },
  });
  await settle();
  controller.abort();
  await assert.rejects(queued, (error: unknown) => {
    assert.equal(error instanceof EngineExecutionError && error.code === "timeout", false);
    return true;
  });
  release?.();
  await holder;
  assert.deepEqual(engine.observedDeadlines, []);
});
