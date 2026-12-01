import assert from "node:assert/strict";
import test from "node:test";
import { parseGromConfig, resolveGromConfig } from "../grom-config.js";
import {
  digestJson,
  type EngineAdapter,
  EngineExecutionError,
  type EngineRequest,
  engineAdapterProtocolVersion,
  executeEngine,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
  type TriageEngineRequest,
  triageContractVersion,
  triageSchemaId,
} from "./contract.js";
import { type ProviderAssignment, ProviderRoutingEngine } from "./provider-routing-engine.js";

function request(overrides: Partial<ReviewEngineRequest> = {}): ReviewEngineRequest {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-1",
    runId: "run-1",
    attemptId: "attempt-1",
    attemptNumber: 1,
    idempotencyKey: "review:1",
    installationId: "10",
    repository: { id: "20", owner: "maintainer", name: "grom" },
    pullRequestNumber: 7,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "a".repeat(40),
    policyHash: `sha256:${"a".repeat(64)}`,
    configurationHash: `sha256:${"b".repeat(64)}`,
    contextManifestDigest: `sha256:${"c".repeat(64)}`,
    contextManifest: {},
    prompt: { content: "review", digest: digestJson("review") },
    snapshot: {
      kind: "read_only_checkout",
      path: "/workspace",
      reviewArtifacts: {
        path: "/controller/review.diff",
        digest: `sha256:${"d".repeat(64)}`,
        byteLength: 0,
        inventory: [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 0 }],
        inventoryDigest: `sha256:${"e".repeat(64)}`,
        sections: [{ path: "src/app.ts", start: 0, end: 0 }],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "grom-provider-router",
      model: "policy-selected",
      credentialMode: "subscription",
    },
    budgets: {
      deadlineAtMs: Date.now() + 60_000,
      maxOutputBytes: 1024,
      maxWeightedTokens: 1000,
      maxCostMicrounits: 0,
    },
    ...overrides,
  };
}

function triageRequest(overrides: Partial<TriageEngineRequest> = {}): TriageEngineRequest {
  const {
    pullRequestNumber,
    headSha: _headSha,
    mergeBaseSha: _mergeBaseSha,
    ...common
  } = request();
  return {
    ...common,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    issueNumber: pullRequestNumber,
    snapshot: { kind: "read_only_checkout", path: common.snapshot.path },
    ...overrides,
  };
}

function adapter(
  provider: "codex" | "claude",
  model: string,
  execute?: EngineAdapter["execute"],
): EngineAdapter {
  return {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: `${provider}-subscription`,
      adapterVersion: "1",
      model,
      credentialMode: `${provider}_subscription`,
      quotaVisibility: "unreadable",
      workflows: ["pull_request_review", "issue_triage", "issue_specification"],
      outputSchemaIds: [reviewSchemaId, triageSchemaId, issueSpecificationSchemaId],
      requiredEnvironmentNames: [],
      reviewProtocol: "repo_tools_v1" as const,
    },
    execute:
      execute ??
      (async (input) => {
        const rawOutput = { provider };
        if (input.workflow !== "pull_request_review") {
          return {
            protocolVersion: engineAdapterProtocolVersion,
            workflow: input.workflow,
            outputContractVersion: input.outputContractVersion,
            outputSchemaId: input.outputSchemaId,
            engine: {
              adapterId: `${provider}-subscription`,
              adapterVersion: "1",
              model,
              credentialMode: `${provider}_subscription`,
              quotaVisibility: "unreadable",
            },
            usage: { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
            responseDigest: digestJson(rawOutput),
            rawOutput,
          };
        }
        const artifacts = input.snapshot.reviewArtifacts;
        const changedPaths = artifacts.inventory.map(({ path }) => path);
        const toolTrace = [
          {
            ordinal: 0,
            callId: "router-repo-changes",
            tool: "repo_changes",
            argumentsDigest: digestJson({ cursor: 0 }),
            responseDigest: digestJson({ inventoryDigest: artifacts.inventoryDigest }),
            success: true,
          },
          ...changedPaths.map((path, index) => ({
            ordinal: index + 1,
            callId: `router-repo-diff-${String(index + 1)}`,
            tool: "repo_diff",
            argumentsDigest: digestJson({ path, cursor: 0 }),
            responseDigest: digestJson({ path, complete: true }),
            success: true,
          })),
        ];
        return {
          protocolVersion: engineAdapterProtocolVersion,
          workflow: input.workflow,
          outputContractVersion: input.outputContractVersion,
          outputSchemaId: input.outputSchemaId,
          engine: {
            adapterId: `${provider}-subscription`,
            adapterVersion: "1",
            model,
            credentialMode: `${provider}_subscription`,
            quotaVisibility: "unreadable",
          },
          usage: { weightedTokens: 1, toolCalls: toolTrace.length, costMicrounits: 0 },
          responseDigest: digestJson(rawOutput),
          rawOutput,
          toolTrace,
          toolTraceDigest: digestJson(toolTrace),
          analysisCondition: "complete" as const,
          providerPromptDigest: input.prompt.digest,
        };
      }),
  };
}

// Fallback eligibility is durable. Production records it in runs.fallback_provider and this test
// uses a flag.
const singleUseFallbackClaim = () => {
  const spent = new Set<string>();
  return (claim: { readonly runId: string }) => {
    if (spent.has(claim.runId)) return false;
    spent.add(claim.runId);
    return true;
  };
};

test("pull request review routes through agentic Codex behind one EngineAdapter", async () => {
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: resolveGromConfig(parseGromConfig("version: 1\n"), undefined).config.engine,
    factories: { codex: (model) => adapter("codex", model) },
    onAssignment: (assignment) => assignments.push(assignment),
  });
  const result = await executeEngine(engine, request(), new AbortController().signal);
  assert.equal(result.engine.adapterId, "codex-subscription");
  assert.equal(result.engine.model, "gpt-6.2-sol");
  assert.deepEqual(
    assignments.map(({ provider, fallback }) => ({ provider, fallback })),
    [{ provider: "codex", fallback: false }],
  );
});

test("pull request review falls back once when Codex never started inference", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  let claudeCalls = 0;
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError("capacity", "provider_unavailable", null, null, {
            weightedTokens: 0,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 0,
          });
        }),
      claude: (model) => {
        claudeCalls += 1;
        return adapter("claude", model);
      },
    },
  });
  const result = await executeEngine(engine, request(), new AbortController().signal);
  assert.equal(result.engine.adapterId, "claude-subscription");
  assert.equal(claudeCalls, 1);
});

test("weighted fallback is reciprocal when Claude was selected first", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  routing:
    mode: weighted
    weights: { codex: 50, claude: 50 }
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) => adapter("codex", model),
      claude: (model) =>
        adapter("claude", model, async () => {
          throw new EngineExecutionError("not logged in", "provider_unavailable", null, null, {
            weightedTokens: 0,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 0,
          });
        }),
    },
    resolveAssignment: () => "claude",
    onAssignment: (assignment) => assignments.push(assignment),
  });

  const result = await executeEngine(engine, request(), new AbortController().signal);
  assert.equal(result.engine.adapterId, "codex-subscription");
  assert.deepEqual(
    assignments.map(({ provider, fallback }) => ({ provider, fallback })),
    [
      { provider: "claude", fallback: false },
      { provider: "codex", fallback: true },
    ],
  );
});

test("weighted fallback starts when the selected provider has no runtime factory", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  routing:
    mode: weighted
    weights: { codex: 50, claude: 50 }
  fallback:
    enabled: true
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: { codex: (model) => adapter("codex", model) },
    resolveAssignment: () => "claude",
    onAssignment: (assignment) => assignments.push(assignment),
  });

  const result = await executeEngine(engine, request(), new AbortController().signal);

  assert.equal(result.engine.adapterId, "codex-subscription");
  assert.deepEqual(
    assignments.map(({ provider, fallback }) => ({ provider, fallback })),
    [
      { provider: "claude", fallback: false },
      { provider: "codex", fallback: true },
    ],
  );
});

test("weighted assignment is sticky across revision changes", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  routing:
    mode: weighted
    weights: { codex: 50, claude: 50 }
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) => adapter("codex", model),
      claude: (model) => adapter("claude", model),
    },
    onAssignment: (assignment) => assignments.push(assignment),
  });
  await executeEngine(engine, triageRequest(), new AbortController().signal);
  await executeEngine(
    engine,
    triageRequest({
      invocationId: "invocation-2",
      attemptId: "attempt-2",
      baseSha: "d".repeat(40),
    }),
    new AbortController().signal,
  );
  const restarted = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) => adapter("codex", model),
      claude: (model) => adapter("claude", model),
    },
    onAssignment: (assignment) => assignments.push(assignment),
  });
  await executeEngine(
    restarted,
    triageRequest({ invocationId: "invocation-3", attemptId: "attempt-3" }),
    new AbortController().signal,
  );
  assert.equal(assignments[0]?.provider, assignments[1]?.provider);
  assert.equal(assignments[0]?.provider, assignments[2]?.provider);
});

test("durable assignment survives restart and routing weight changes", async () => {
  const fixed = resolveGromConfig(parseGromConfig("version: 1\n"), undefined).config.engine;
  const weighted = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  routing:
    mode: weighted
    weights: { codex: 0, claude: 100 }
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  let saved: "codex" | "claude" | undefined;
  const resolveAssignment = (input: { proposedProvider: "codex" | "claude" }) => {
    saved ??= input.proposedProvider;
    return saved;
  };
  const factories = {
    codex: (model: string) => adapter("codex", model),
    claude: (model: string) => adapter("claude", model),
  };
  await executeEngine(
    new ProviderRoutingEngine({
      defaultPolicy: fixed,
      factories,
      resolveAssignment,
      claimFallback: singleUseFallbackClaim(),
    }),
    triageRequest(),
    new AbortController().signal,
  );
  const result = await executeEngine(
    new ProviderRoutingEngine({
      defaultPolicy: weighted,
      factories,
      resolveAssignment,
      claimFallback: singleUseFallbackClaim(),
    }),
    triageRequest({ invocationId: "invocation-2", attemptId: "attempt-2" }),
    new AbortController().signal,
  );
  assert.equal(result.engine.adapterId, "codex-subscription");
});

test("disabling provider stickiness skips reads and writes of durable assignments", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  routing:
    mode: weighted
    weights: { codex: 0, claude: 100 }
    sticky:
      enabled: false
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  let consulted = 0;
  const engine = new ProviderRoutingEngine({
    defaultPolicy: policy,
    factories: {
      codex: (model: string) => adapter("codex", model),
      claude: (model: string) => adapter("claude", model),
    },
    resolveAssignment: () => {
      consulted += 1;
      return "codex";
    },
    claimFallback: singleUseFallbackClaim(),
  });
  const result = await executeEngine(engine, triageRequest(), new AbortController().signal);

  assert.equal(consulted, 0);
  assert.equal(result.engine.adapterId, "claude-subscription");
});

test("fixture matrix sends every workflow through both provider contracts", async () => {
  const workflows = [
    ["pull_request_review", reviewContractVersion, reviewSchemaId],
    ["issue_triage", triageContractVersion, triageSchemaId],
    ["issue_specification", issueSpecificationContractVersion, issueSpecificationSchemaId],
  ] as const;
  for (const provider of ["codex", "claude"] as const) {
    const policy = resolveGromConfig(
      parseGromConfig(`version: 1
engine:
  routing:
    mode: fixed
    provider: ${provider}
  providers:
    claude:
      enabled: true
`),
      undefined,
    ).config.engine;
    const engine = new ProviderRoutingEngine({
      claimFallback: singleUseFallbackClaim(),
      defaultPolicy: policy,
      factories: {
        codex: (model) => adapter("codex", model),
        claude: (model) => adapter("claude", model),
      },
    });
    for (const [workflow, outputContractVersion, outputSchemaId] of workflows) {
      const base = request({
        invocationId: `${provider}:${workflow}`,
        attemptId: `${provider}:${workflow}:attempt`,
        runId: `${provider}:${workflow}:run`,
        idempotencyKey: `${provider}:${workflow}:key`,
        workflow: "pull_request_review",
      });
      const { pullRequestNumber, headSha, mergeBaseSha, ...common } = base;
      const input = (
        workflow === "pull_request_review"
          ? { ...base, workflow, outputContractVersion, outputSchemaId }
          : {
              ...common,
              workflow,
              outputContractVersion,
              outputSchemaId,
              issueNumber: pullRequestNumber,
              snapshot: { kind: "read_only_checkout", path: common.snapshot.path },
            }
      ) as EngineRequest;
      const result = await executeEngine(engine, input, new AbortController().signal);
      assert.equal(result.engine.adapterId, `${provider}-subscription`);
      assert.equal(result.workflow, workflow);
    }
  }
});

test("named fallback runs once only after explicit zero measured usage", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError("capacity", "provider_unavailable", null, null, {
            weightedTokens: 0,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 0,
          });
        }),
      claude: (model) => adapter("claude", model),
    },
    onAssignment: (assignment) => assignments.push(assignment),
  });
  const result = await executeEngine(engine, triageRequest(), new AbortController().signal);
  assert.equal(result.engine.adapterId, "claude-subscription");
  assert.deepEqual(
    assignments.map(({ provider, fallback, invocationId }) => ({
      provider,
      fallback,
      invocationId,
    })),
    [
      { provider: "codex", fallback: false, invocationId: "invocation-1" },
      { provider: "claude", fallback: true, invocationId: "invocation-1:fallback:1" },
    ],
  );
});

test("sequential passes share one provider switch per run", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError("capacity", "provider_unavailable", null, null, {
            weightedTokens: 0,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 0,
          });
        }),
      claude: (model) => adapter("claude", model),
    },
    onAssignment: (assignment) => assignments.push(assignment),
  });
  const signal = new AbortController().signal;

  // A saturated admission gate runs the passes one at a time, so their execute calls cannot
  // overlap.
  const first = await executeEngine(engine, triageRequest(), signal);
  assert.equal(first.engine.adapterId, "claude-subscription");
  await assert.rejects(
    executeEngine(engine, triageRequest({ invocationId: "invocation-1:pass:2" }), signal),
    (error: unknown) => (error as { readonly code?: string }).code === "provider_unavailable",
  );

  assert.deepEqual(
    assignments.filter(({ fallback }) => fallback).map(({ provider }) => provider),
    ["claude"],
  );
});

test("a run's used fallback survives a coordinator restart", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const claimed = new Map<string, string>();
  const claimFallback = (claim: { readonly runId: string; readonly provider: string }) => {
    if (claimed.has(claim.runId)) return false;
    claimed.set(claim.runId, claim.provider);
    return true;
  };
  const build = () =>
    new ProviderRoutingEngine({
      defaultPolicy: policy,
      factories: {
        codex: (model) =>
          adapter("codex", model, async () => {
            throw new EngineExecutionError("capacity", "provider_unavailable", null, null, {
              weightedTokens: 0,
              toolCalls: 0,
              costMicrounits: 0,
              cacheWriteInputTokens: 0,
            });
          }),
        claude: (model) => adapter("claude", model),
      },
      claimFallback,
    });
  const signal = new AbortController().signal;
  const spent = await executeEngine(build(), triageRequest(), signal);
  assert.equal(spent.engine.adapterId, "claude-subscription");

  // The specification for the same issue run starts in a new process after its fallback has already
  // been used.
  await assert.rejects(
    executeEngine(build(), triageRequest({ invocationId: "invocation-1:attempt:2" }), signal),
    (error: unknown) => (error as { readonly code?: string }).code === "provider_unavailable",
  );

  // Each run uses its own fallback allowance.
  const other = await executeEngine(
    build(),
    triageRequest({ runId: "run-2", invocationId: "invocation-2" }),
    signal,
  );
  assert.equal(other.engine.adapterId, "claude-subscription");
  assert.deepEqual(
    [...claimed.entries()],
    [
      ["run-1", "claude"],
      ["run-2", "claude"],
    ],
  );
});

test("rate limit with zero measured usage starts the second provider once", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  let claudeCalls = 0;
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError("accounts exhausted", "rate_limited", null, null, {
            weightedTokens: 0,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 0,
          });
        }),
      claude: (model) => {
        claudeCalls += 1;
        return adapter("claude", model);
      },
    },
  });

  const result = await executeEngine(engine, triageRequest(), new AbortController().signal);

  assert.equal(result.engine.adapterId, "claude-subscription");
  assert.equal(claudeCalls, 1);
});

test("cancellation after a primary failure prevents fallback from being announced or started", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  let claudeCalls = 0;
  const controller = new AbortController();
  const zeroUsage = {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
    cacheWriteInputTokens: 0,
  };
  const primaryError = new EngineExecutionError(
    "primary unavailable",
    "provider_unavailable",
    null,
    null,
    zeroUsage,
  );
  Object.defineProperty(primaryError, "measuredUsage", {
    get: () => {
      controller.abort();
      return zeroUsage;
    },
  });
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw primaryError;
        }),
      claude: (model) => {
        claudeCalls += 1;
        return adapter("claude", model);
      },
    },
    onAssignment: (assignment) => assignments.push(assignment),
  });

  await assert.rejects(
    engine.execute(triageRequest(), controller.signal),
    (error: unknown) =>
      error instanceof EngineExecutionError &&
      error.code === "provider_unavailable" &&
      error.operatorDiagnostic === primaryError.message,
  );
  assert.equal(claudeCalls, 0);
  assert.deepEqual(
    assignments.map(({ provider, fallback }) => ({ provider, fallback })),
    [{ provider: "codex", fallback: false }],
  );
});

test("an expired deadline prevents publication of a fallback assignment", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const times = [0, 0, 0, 100];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError(
            "primary unavailable",
            "provider_unavailable",
            null,
            null,
            {
              weightedTokens: 0,
              toolCalls: 0,
              costMicrounits: 0,
              cacheWriteInputTokens: 0,
            },
          );
        }),
      claude: (model) => adapter("claude", model),
    },
    onAssignment: (assignment) => assignments.push(assignment),
    now: () => times.shift() ?? 100,
  });

  await assert.rejects(
    engine.execute(
      triageRequest({ budgets: { ...request().budgets, deadlineAtMs: 50 } }),
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "timeout",
  );
  assert.deepEqual(
    assignments.map(({ provider, fallback }) => ({ provider, fallback })),
    [{ provider: "codex", fallback: false }],
  );
});

test("failure to create a fallback adapter cannot publish a provider switch", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const assignments: ProviderAssignment[] = [];
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError(
            "primary unavailable",
            "provider_unavailable",
            null,
            null,
            {
              weightedTokens: 0,
              toolCalls: 0,
              costMicrounits: 0,
              cacheWriteInputTokens: 0,
            },
          );
        }),
      claude: () => {
        throw new EngineExecutionError("fallback unsupported", "unsupported_contract");
      },
    },
    onAssignment: (assignment) => assignments.push(assignment),
  });

  await assert.rejects(
    executeEngine(engine, triageRequest(), new AbortController().signal),
    (error: unknown) =>
      error instanceof EngineExecutionError && error.code === "unsupported_contract",
  );
  assert.deepEqual(
    assignments.map(({ provider, fallback }) => ({ provider, fallback })),
    [{ provider: "codex", fallback: false }],
  );
});

test("unavailable usage never starts fallback", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  let claudeCalls = 0;
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError("capacity", "provider_unavailable");
        }),
      claude: (model) => {
        claudeCalls += 1;
        return adapter("claude", model);
      },
    },
  });
  await assert.rejects(
    executeEngine(engine, triageRequest(), new AbortController().signal),
    (error: unknown) =>
      error instanceof EngineExecutionError && error.code === "provider_unavailable",
  );
  assert.equal(claudeCalls, 0);
});

test("cache write usage never starts fallback", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  let claudeCalls = 0;
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) =>
        adapter("codex", model, async () => {
          throw new EngineExecutionError("capacity", "provider_unavailable", null, null, {
            weightedTokens: 0,
            toolCalls: 0,
            costMicrounits: 0,
            cacheWriteInputTokens: 1,
          });
        }),
      claude: (model) => {
        claudeCalls += 1;
        return adapter("claude", model);
      },
    },
  });

  await assert.rejects(
    executeEngine(engine, triageRequest(), new AbortController().signal),
    (error: unknown) =>
      error instanceof EngineExecutionError && error.code === "provider_unavailable",
  );
  assert.equal(claudeCalls, 0);
});

test("a failed fallback cannot reopen provider routing through durable retry", async () => {
  const policy = resolveGromConfig(
    parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
  providers:
    claude:
      enabled: true
`),
    undefined,
  ).config.engine;
  const unavailable = async () => {
    throw new EngineExecutionError("capacity", "provider_unavailable", null, null, {
      weightedTokens: 0,
      toolCalls: 0,
      costMicrounits: 0,
      cacheWriteInputTokens: 0,
    });
  };
  const engine = new ProviderRoutingEngine({
    claimFallback: singleUseFallbackClaim(),
    defaultPolicy: policy,
    factories: {
      codex: (model) => adapter("codex", model, unavailable),
      claude: (model) => adapter("claude", model, unavailable),
    },
  });

  await assert.rejects(
    executeEngine(engine, triageRequest(), new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "provider_unavailable");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
      });
      assert.equal(error.durableRetryAllowed, false);
      assert.ok(error.cause instanceof EngineExecutionError);
      assert.equal(error.cause.operatorDiagnostic, "capacity");
      assert.match(String(error.operatorDiagnostic), /fallback=capacity; primary=capacity/u);
      return true;
    },
  );
});
