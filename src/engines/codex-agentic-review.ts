import { rmSync } from "node:fs";
import {
  type AnalysisContainerSessionRequest,
  openAnalysisContainerSession,
} from "../analysis-container.js";
import type {
  RepositoryToolBroker,
  RepositoryToolBrokerOptions,
} from "../repository-tool-broker.js";
import { repositoryDynamicTools } from "../repository-tool-broker.js";
import { createAnalysisSnapshotDirectory } from "../runtime-paths.js";
import {
  type AgenticReviewResult,
  type AgenticTurnDriver,
  type AgenticTurnResult,
  leadReviewInstructions,
  measuredAgenticUsage,
  runAgenticReview,
} from "./agentic-review-runner.js";
import {
  CodexAppServerProtocolError,
  type CodexAppServerTurnResult,
  runCodexAppServerTurn,
} from "./codex-app-server-client.js";
import { CodexAppServerContainerTransport } from "./codex-app-server-container-transport.js";
import {
  type AgenticToolEventV1,
  digestJson,
  EngineExecutionError,
  type JsonValue,
} from "./contract.js";
import type { EngineRequest } from "./contract.js";

export type CodexAgenticReviewResult = AgenticReviewResult;

interface CodexAgenticReviewOptions {
  readonly providerImage: string;
  readonly computeImage?: string;
  readonly codexHomePath: string;
  readonly model: string;
  readonly effort: "medium" | "high" | "xhigh";
  readonly forbiddenCredentialValues: readonly string[];
  readonly outputSchema: JsonValue;
  readonly turnDriver?: AgenticTurnDriver;
  readonly openSession?: typeof openAnalysisContainerSession;
  readonly brokerFactory?: (options: RepositoryToolBrokerOptions) => RepositoryToolBroker;
  readonly now?: () => number;
  readonly onToolEvent?: (event: AgenticToolEventV1) => Promise<void>;
}

// Cap for a SINGLE JSONL line of an app-server session: the envelope event exceeds the artifact
// budget, and a 4x cap with a 512 KiB floor truncated the legitimate final output of a large review.
export function sessionOutputLimit(maxOutputBytes: number): number {
  return Math.min(16 * 1024 * 1024, Math.max(4 * 1024 * 1024, maxOutputBytes * 4));
}

export class CodexTurnDriver implements AgenticTurnDriver {
  readonly cacheSemantics = "codex" as const;
  readonly #options: CodexAgenticReviewOptions;
  readonly #openSession: typeof openAnalysisContainerSession;
  readonly #now: () => number;

  constructor(options: CodexAgenticReviewOptions) {
    this.#options = options;
    this.#openSession = options.openSession ?? openAnalysisContainerSession;
    this.#now = options.now ?? Date.now;
  }

  async runTurn(input: Parameters<AgenticTurnDriver["runTurn"]>[0]): Promise<AgenticTurnResult> {
    const providerSnapshot = createAnalysisSnapshotDirectory("grom-provider-control-");
    try {
      const sessionRequest: AnalysisContainerSessionRequest = {
        image: this.#options.providerImage,
        snapshotPath: providerSnapshot,
        command: [
          "codex",
          "app-server",
          "--stdio",
          "--strict-config",
          "--config",
          'model_reasoning_summary="none"',
          "--config",
          'approval_policy="never"',
          "--config",
          'default_permissions="grom-provider-control-plane"',
          "--config",
          'permissions.grom-provider-control-plane.filesystem={":minimal"="read","/codex-home"="deny"}',
          "--config",
          "permissions.grom-provider-control-plane.network.enabled=false",
          "--config",
          "agents.enabled=false",
        ],
        environmentSource: process.env,
        allowedEnvironmentNames: [],
        forbiddenCredentialValues: this.#options.forbiddenCredentialValues,
        timeoutMs: input.budgets.deadlineAtMs - this.#now(),
        maxOutputBytes: sessionOutputLimit(input.budgets.maxOutputBytes),
        maxInputBytes: 16 * 1024 * 1024,
        signal: input.signal,
        providerControlPlane: {
          kind: "codex",
          credentialDirectory: this.#options.codexHomePath,
        },
      };
      const session = this.#openSession(sessionRequest);
      const transport = new CodexAppServerContainerTransport(session);
      let turn: CodexAppServerTurnResult | undefined;
      let turnFailure: unknown;
      try {
        turn = await runCodexAppServerTurn({
          transport,
          model: this.#options.model,
          cwd: "/workspace",
          baseInstructions: input.baseInstructions,
          prompt: input.prompt,
          outputSchema: input.outputSchema,
          tools: input.tools,
          effort: this.#options.effort,
          signal: input.signal,
          executeTool: input.executeTool,
          observeHostedWeb: input.observeHostedWeb,
          now: this.#now,
          ...(input.onToolResult === undefined ? {} : { onToolResult: input.onToolResult }),
        });
      } catch (error) {
        turnFailure = error;
      } finally {
        transport.stop();
      }
      const completion = await session.completion;
      if (turnFailure !== undefined) {
        const reason = turnFailure instanceof Error ? turnFailure.message : "unknown turn failure";
        if (turnFailure instanceof CodexAppServerProtocolError) {
          throw new EngineExecutionError(
            "Codex app-server turn failed",
            input.signal.aborted ? "cancelled" : turnFailure.failureCode,
            null,
            `${reason}; container_outcome=${completion.outcome}; exit_code=${String(completion.exitCode)}; stderr_bytes=${String(Buffer.byteLength(completion.stderr))}; stderr_digest=${digestJson(completion.stderr)}`,
            turnFailure.usage === null
              ? null
              : measuredAgenticUsage(turnFailure.usage, turnFailure.toolCalls, "codex"),
          );
        }
        throw new Error(
          `Codex app-server turn failed: ${reason}; container_outcome=${completion.outcome}; ` +
            `exit_code=${String(completion.exitCode)}; stderr_bytes=${String(Buffer.byteLength(completion.stderr))}; ` +
            `stderr_digest=${digestJson(completion.stderr)}`,
        );
      }
      if (completion.outcome !== "completed") {
        throw new Error(
          `Codex app-server container ended as ${completion.outcome}; ` +
            `exit_code=${String(completion.exitCode)}; stderr_bytes=${String(Buffer.byteLength(completion.stderr))}; ` +
            `stderr_digest=${digestJson(completion.stderr)}`,
        );
      }
      if (turn === undefined) throw new Error("Codex app-server returned no turn");
      return turn;
    } finally {
      rmSync(providerSnapshot, { recursive: true, force: true });
    }
  }
}

export class CodexAgenticReviewRunner {
  readonly #options: CodexAgenticReviewOptions;

  constructor(options: CodexAgenticReviewOptions) {
    this.#options = options;
  }

  async run(
    request: EngineRequest,
    prompt: string,
    signal: AbortSignal,
    turnOptions: {
      readonly baseInstructions?: string;
      readonly outputSchema?: JsonValue;
    } = {},
  ): Promise<CodexAgenticReviewResult> {
    return await runAgenticReview({
      request,
      prompt,
      signal,
      driver: this.#options.turnDriver ?? new CodexTurnDriver(this.#options),
      tools: repositoryDynamicTools,
      baseInstructions: turnOptions.baseInstructions ?? leadReviewInstructions,
      outputSchema: turnOptions.outputSchema ?? this.#options.outputSchema,
      computeImage: this.#options.computeImage ?? this.#options.providerImage,
      forbiddenCredentialValues: this.#options.forbiddenCredentialValues,
      ...(this.#options.brokerFactory === undefined
        ? {}
        : { brokerFactory: this.#options.brokerFactory }),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      ...(this.#options.onToolEvent === undefined
        ? {}
        : { onToolEvent: this.#options.onToolEvent }),
    });
  }
}
