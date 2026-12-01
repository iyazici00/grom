import assert from "node:assert/strict";
import test from "node:test";
import type { AnalysisContainerResult, AnalysisContainerSession } from "../analysis-container.js";
import type { AgenticTurnDriver } from "./agentic-review-runner.js";
import {
  CodexAgenticReviewRunner,
  CodexTurnDriver,
  sessionOutputLimit,
} from "./codex-agentic-review.js";
import { EngineExecutionError, type EngineRequest, type JsonValue } from "./contract.js";

class Lines implements AsyncIterable<string> {
  readonly #values: string[] = [];
  readonly #waiters: ((value: IteratorResult<string>) => void)[] = [];
  #ended = false;

  push(value: JsonValue): void {
    const line = JSON.stringify(value);
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#values.push(line);
    else waiter({ done: false, value: line });
  }

  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        const value = this.#values.shift();
        if (value !== undefined) return { done: false, value };
        if (this.#ended) return { done: true, value: undefined };
        return await new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

// A 256 KiB artifact budget used to limit the session line to 1 MiB. A single larger app-server
// JSONL event could discard completed stages.
test("the session line budget keeps headroom over the artifact budget", () => {
  assert.equal(sessionOutputLimit(256 * 1024), 4 * 1024 * 1024);
  assert.equal(sessionOutputLimit(1024 * 1024), 4 * 1024 * 1024);
  assert.equal(sessionOutputLimit(8 * 1024 * 1024), 16 * 1024 * 1024);
});

test("Codex turn driver preserves invalid_output and measured usage", async () => {
  const lines = new Lines();
  const completion: AnalysisContainerResult = {
    containerName: "grom-analysis-fixture",
    outcome: "completed",
    exitCode: 0,
    stdout: "",
    stderr: "",
  };
  const session: AnalysisContainerSession = {
    lines,
    completion: Promise.resolve(completion),
    send(line) {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.id === 1) lines.push({ id: 1, result: { userAgent: "codex" } });
      if (message.id === 2) lines.push({ id: 2, result: { thread: { id: "thread-1" } } });
      if (message.id === 3) {
        lines.push({ id: 3, result: { turn: { id: "turn-1" } } });
        lines.push({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last: {
                inputTokens: 10,
                cachedInputTokens: 3,
                cacheWriteInputTokens: 1,
                outputTokens: 5,
                reasoningOutputTokens: 2,
              },
            },
          },
        });
        lines.push({
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
              items: [{ type: "agentMessage", id: "answer", text: "not JSON" }],
            },
          },
        });
      }
    },
    stop: () => lines.end(),
  };
  const driver = new CodexTurnDriver({
    providerImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    openSession: () => session,
    now: () => 1_000,
  });
  await assert.rejects(
    driver.runTurn({
      prompt: "provider prompt",
      baseInstructions: "controller policy",
      outputSchema: { type: "object" },
      tools: [],
      budgets: {
        deadlineAtMs: 11_000,
        maxOutputBytes: 256 * 1024,
        maxWeightedTokens: 64_000,
        maxCostMicrounits: 0,
      },
      signal: new AbortController().signal,
      canCompleteReview: () => false,
      executeTool: async () => ({ content: "unused", success: false }),
      observeHostedWeb: async () => ({ content: "unused", success: false }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "invalid_output");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 14,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 1,
        cacheReadInputTokens: 3,
      });
      return true;
    },
  );
});

test("Codex turn failure without provider counters keeps usage unknown", async () => {
  const lines = new Lines();
  const session: AnalysisContainerSession = {
    lines,
    completion: Promise.resolve({
      containerName: "grom-analysis-fixture",
      outcome: "completed",
      exitCode: 0,
      stdout: "",
      stderr: "",
    }),
    send(line) {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.id === 1) lines.push({ id: 1, result: { userAgent: "codex" } });
      if (message.id === 2) lines.push({ id: 2, result: { thread: { id: "thread-1" } } });
      if (message.id === 3) {
        lines.push({ id: 3, result: { turn: { id: "turn-1" } } });
        lines.push({
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "failed",
              error: {
                message: "authentication failed",
                codexErrorInfo: {
                  responseTooManyFailedAttempts: { httpStatusCode: 401 },
                },
              },
              items: [],
            },
          },
        });
      }
    },
    stop: () => lines.end(),
  };
  const adapter = new CodexTurnDriver({
    providerImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    openSession: () => session,
    now: () => 1_000,
  });

  await assert.rejects(
    adapter.runTurn({
      prompt: "provider prompt",
      baseInstructions: "controller policy",
      outputSchema: { type: "object" },
      tools: [],
      budgets: {
        deadlineAtMs: 11_000,
        maxOutputBytes: 256 * 1024,
        maxWeightedTokens: 64_000,
        maxCostMicrounits: 0,
      },
      signal: new AbortController().signal,
      canCompleteReview: () => false,
      executeTool: async () => ({ content: "unused", success: false }),
      observeHostedWeb: async () => ({ content: "unused", success: false }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "provider_unavailable");
      assert.equal(error.measuredUsage, null);
      return true;
    },
  );
});

test("Codex exposes the same repository tools to all agentic workflows", async () => {
  const seen = new Map<string, readonly string[]>();
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "codex" as const,
    async runTurn(input) {
      const workflow = JSON.parse(input.prompt) as { readonly workflow: string };
      seen.set(
        workflow.workflow,
        input.tools.map(({ name }) => name),
      );
      let rawOutput = {};
      if (workflow.workflow === "pull_request_review") {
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
        rawOutput = {};
      }
      return {
        rawOutput,
        toolTrace: [],
        usage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      };
    },
  };
  const runner = new CodexAgenticReviewRunner({
    providerImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/codex-home",
    model: "gpt-5",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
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
    now: () => 0,
  });
  for (const workflow of ["pull_request_review", "issue_triage", "issue_specification"] as const) {
    const request = {
      workflow,
      invocationId: `invocation-${workflow}`,
      runId: `run-${workflow}`,
      repository: { id: "200000001", owner: "maintainer", name: "grom" },
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      snapshot: {
        kind: "read_only_checkout",
        path: "/workspace",
        ...(workflow === "pull_request_review"
          ? {
              reviewArtifacts: {
                path: "/review.diff",
                digest: `sha256:${"c".repeat(64)}`,
                byteLength: 0,
                inventory: [],
                inventoryDigest: `sha256:${"d".repeat(64)}`,
                sections: [],
                anchorRanges: [],
              },
            }
          : {}),
      },
      budgets: { deadlineAtMs: 1_000, maxOutputBytes: 1_024 },
    } as unknown as EngineRequest;
    await runner.run(request, JSON.stringify({ workflow }), new AbortController().signal);
  }
  const expected = ["repo_changes", "repo_read", "repo_search", "repo_diff", "repo_shell"];
  assert.deepEqual(seen.get("pull_request_review"), [
    ...expected,
    "submit_finding",
    "withdraw_finding",
    "request_review_completion",
  ]);
  assert.deepEqual(seen.get("issue_triage"), expected);
  assert.deepEqual(seen.get("issue_specification"), expected);
});
