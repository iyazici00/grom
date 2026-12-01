import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { AnalysisContainerRequest, AnalysisContainerResult } from "../analysis-container.js";
import type { AgenticTurnDriver } from "./agentic-review-runner.js";
import {
  ClaudeSubscriptionEngine,
  observeClaudeSubscriptionAuth,
} from "./claude-subscription-engine.js";
import {
  digestJson,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  executeEngine,
  type IssueSpecificationEngineRequest,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  type JsonValue,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
  type TriageEngineRequest,
  triageContractVersion,
  triageSchemaId,
} from "./contract.js";
import {
  canonicalIssueAnalysisOutputSchema,
  canonicalIssueSpecificationOutputSchema,
} from "./review-schemas.js";

const rawOutput = JSON.parse(
  readFileSync(
    new URL("../../fixtures/issue-analysis.v1/valid/ready.json", import.meta.url),
    "utf8",
  ),
) as JsonValue;

const agenticToolNames = ["repo_changes", "repo_read", "repo_search", "repo_diff", "repo_shell"];

function reviewRequest(nowMs: number): ReviewEngineRequest {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-claude",
    runId: "run-claude",
    attemptId: "attempt-claude",
    attemptNumber: 1,
    idempotencyKey: "review:claude",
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
        inventory: [],
        inventoryDigest: `sha256:${"e".repeat(64)}`,
        sections: [],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "claude-subscription",
      model: "claude-opus-4-7",
      credentialMode: "claude_subscription_oauth",
    },
    budgets: {
      deadlineAtMs: nowMs + 10_000,
      maxOutputBytes: 256 * 1024,
      maxWeightedTokens: 64_000,
      maxCostMicrounits: 0,
    },
  };
}

function request(nowMs: number): TriageEngineRequest {
  const {
    pullRequestNumber: _pullRequestNumber,
    headSha: _headSha,
    mergeBaseSha: _mergeBaseSha,
    ...common
  } = reviewRequest(nowMs);
  return {
    ...common,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    issueNumber: 7,
    snapshot: { kind: "read_only_checkout", path: "/workspace" },
  };
}

function result(stdout: unknown, exitCode = 0): AnalysisContainerResult {
  return {
    containerName: "claude-fixture",
    outcome: exitCode === 0 ? "completed" : "failed",
    exitCode,
    stdout: JSON.stringify(stdout),
    stderr: "",
  };
}

test("Claude issue analysis is one repository-aware directly typed agentic session", async () => {
  const nowMs = 1_000;
  let calls = 0;
  let outputSchema: JsonValue | undefined;
  let tools: readonly string[] = [];
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      calls += 1;
      outputSchema = input.outputSchema;
      tools = input.tools.map(({ name }) => name);
      return {
        rawOutput,
        toolTrace: [
          {
            ordinal: 1,
            callId: "call-issue",
            tool: "repo_search",
            arguments: { query: "LiveIssueTriageProcessor" },
            responseDigest: digestJson("evidence"),
            success: true,
            observation: { evidence_id: "e1", source: "src/live-issue-triage-processor.ts" },
          },
        ],
        usage: {
          inputTokens: 100,
          cachedInputTokens: 40,
          cacheWriteInputTokens: 5,
          outputTokens: 20,
          reasoningTokens: 7,
        },
      };
    },
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () => ({ execute: async () => assert.fail("unexpected tool call") }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    request(nowMs),
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(output.rawOutput, rawOutput);
  assert.equal(output.usage.cacheReadInputTokens, 40);
  assert.equal(output.usage.toolCalls, 1);
  assert.equal(calls, 1);
  assert.deepEqual(outputSchema, canonicalIssueAnalysisOutputSchema);
  assert.deepEqual(tools, agenticToolNames);
});

test("Claude usage counts cache writes and treats cache reads separately from input_tokens", async () => {
  const nowMs = 1_000;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn() {
      return {
        rawOutput,
        toolTrace: [],
        usage: {
          inputTokens: 102,
          cachedInputTokens: 640_000,
          cacheWriteInputTokens: 30_000,
          outputTokens: 20_000,
          reasoningTokens: 10_000,
        },
      };
    },
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () => ({ execute: async () => assert.fail("unexpected tool call") }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    request(nowMs),
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(output.usage.cacheReadInputTokens, 640_000);
  assert.equal(output.usage.uncachedInputTokens, 102);
  assert.equal(output.usage.weightedTokens, 102 + 30_000 + 20_000 + 10_000);
});

test("a Claude triage run that exceeds its budget fails terminally", async () => {
  const nowMs = 1_000;
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver: {
      cacheSemantics: "claude" as const,
      async runTurn() {
        return {
          rawOutput,
          toolTrace: [],
          usage: {
            inputTokens: 102,
            cachedInputTokens: 640_000,
            cacheWriteInputTokens: 90_000,
            outputTokens: 0,
            reasoningTokens: 0,
          },
        };
      },
    },
    brokerFactory: () => ({ execute: async () => assert.fail("unexpected tool call") }) as never,
    now: () => nowMs,
  });
  await assert.rejects(
    executeEngine(adapter, request(nowMs), new AbortController().signal, () => nowMs),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "budget_exhausted");
      assert.equal(error.measuredUsage?.weightedTokens, 90_102);
      return true;
    },
  );
});

test("Claude issue specification receives the assembled canonical schema", async () => {
  const nowMs = 1_000;
  let outputSchema: JsonValue | undefined;
  let tools: readonly string[] = [];
  const specification = JSON.parse(
    readFileSync(
      new URL("../../fixtures/issue-specification.v2/valid/ready.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      outputSchema = input.outputSchema;
      tools = input.tools.map(({ name }) => name);
      return {
        rawOutput: specification,
        toolTrace: [],
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
        },
      };
    },
  };
  const {
    workflow: _workflow,
    outputContractVersion: _contract,
    outputSchemaId: _schema,
    ...base
  } = request(nowMs);
  const specificationRequest: IssueSpecificationEngineRequest = {
    ...base,
    workflow: "issue_specification",
    outputContractVersion: issueSpecificationContractVersion,
    outputSchemaId: issueSpecificationSchemaId,
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () => ({ execute: async () => assert.fail("unexpected tool call") }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    specificationRequest,
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(output.rawOutput, specification);
  assert.deepEqual(outputSchema, canonicalIssueSpecificationOutputSchema);
  assert.deepEqual(tools, agenticToolNames);
});

test("Claude adapter serves pull request review through one model-owned agentic session", async () => {
  const nowMs = 1_000;
  let calls = 0;
  let tools: readonly string[] = [];
  const review = JSON.parse(
    readFileSync(
      new URL("../../fixtures/review.v5/valid/no-findings.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      calls += 1;
      tools = input.tools.map(({ name }) => name);
      const requested = await input.executeTool({
        callId: "request-completion",
        tool: "request_review_completion",
        arguments: {},
      });
      const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
      const observed = await input.executeTool({
        callId: "completion-evidence",
        tool: "repo_read",
        arguments: {
          path: "src/completion-evidence.ts",
          review_challenge_nonce: challenge.challenge_nonce,
        },
      });
      assert.match(observed.content, /Completion is now authorized/u);
      const { findings: _findings, ...finalReview } = review as Record<string, JsonValue>;
      return {
        rawOutput: finalReview,
        toolTrace: [
          {
            ordinal: 1,
            callId: "call-1",
            tool: "repo_read",
            arguments: { path: "src/serve.ts" },
            responseDigest: digestJson("evidence"),
            success: true,
            observation: { evidence_id: "e1", source: "src/serve.ts" },
          },
        ],
        usage: {
          inputTokens: 100,
          cachedInputTokens: 40,
          cacheWriteInputTokens: 5,
          outputTokens: 20,
          reasoningTokens: 7,
        },
      };
    },
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    reviewRequest(nowMs),
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(output.rawOutput, review);
  assert.equal(output.analysisCondition, "complete");
  assert.equal(output.usage.weightedTokens, 132);
  assert.equal(calls, 1);
  assert.deepEqual(tools, [
    ...agenticToolNames,
    "submit_finding",
    "withdraw_finding",
    "request_review_completion",
  ]);
  const tightRequest = reviewRequest(nowMs);
  const overBudget = await executeEngine(
    adapter,
    { ...tightRequest, budgets: { ...tightRequest.budgets, maxWeightedTokens: 100 } },
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(overBudget.analysisCondition, "budget_exhausted");
  assert.deepEqual(overBudget.rawOutput, review);
});

test("Claude control-plane auth probe is bounded and exposes no account data", async () => {
  let captured: AnalysisContainerRequest | undefined;
  const authenticated = await observeClaudeSubscriptionAuth({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    snapshotPath: "/workspace",
    forbiddenCredentialValues: [],
    runner: {
      async run(input) {
        captured = input;
        return result({ authenticated: true });
      },
    },
  });
  assert.deepEqual(authenticated, { authenticated: true });
  assert.deepEqual(captured?.command, ["node", "/opt/grom/dist/engines/claude-auth-runner.js"]);
  assert.equal(captured?.stdin, undefined);
  assert.equal(captured?.maxOutputBytes, 4_096);
});

test("a missing Claude OAuth profile is a provider outage, not an unclassified crash", async () => {
  await assert.rejects(
    observeClaudeSubscriptionAuth({
      image: `sha256:${"d".repeat(64)}`,
      claudeHomePath: "/operator/claude-home",
      snapshotPath: "/workspace",
      forbiddenCredentialValues: [],
      runner: {
        async run() {
          return result({ authenticated: false });
        },
      },
    }),
    (error: unknown) =>
      error instanceof EngineExecutionError && error.code === "provider_unavailable",
  );
});
