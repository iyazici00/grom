import { randomUUID } from "node:crypto";
import {
  EngineExecutionError,
  isDegradedEngineFailureCode,
  isZeroMeasuredUsage,
  type EngineFailureCode,
} from "./engines/contract.js";
import type { ClaimedAttempt, CoordinatorRepository, InferenceRun } from "./storage/repository.js";
import type { TargetObservation } from "./storage/repository.js";

interface ExecuteInferenceBase {
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly expectedVersion: number;
  readonly observation: TargetObservation;
}

type ExecuteInference = ExecuteInferenceBase &
  (
    | { readonly claim: "initial" }
    | {
        readonly claim: "retry";
        readonly leaseOwner: string;
        readonly leaseExpiresAtMs: number;
      }
  );

interface InferenceResult {
  readonly resultDigest: string;
}

interface InferenceAttempt {
  readonly attemptId: string;
  readonly attemptNumber: number;
}

type Inference = (
  input: InferenceRun,
  signal: AbortSignal,
  attempt: InferenceAttempt,
) => Promise<InferenceResult>;

const retryableEngineFailureCodes = new Set<EngineFailureCode>([
  "rate_limited",
  "transient_capacity",
  "provider_unavailable",
  "process_failed",
]);

// Marks an attempt as "safe to execute again": parallel passes of one attempt must surface the
// failure that forbids a retry, otherwise inference already started by a sibling pass would run
// a second time.
export function durableRetryAllowedForAttempt(error: unknown): boolean {
  return retryReasonCode(error) !== null;
}

function retryReasonCode(
  error: unknown,
): "transient_provider" | "transient_capacity" | "rate_limited" | null {
  if (!(error instanceof EngineExecutionError)) return null;
  if (!error.durableRetryAllowed) return null;
  if (!retryableEngineFailureCodes.has(error.code)) return null;
  if (!isZeroMeasuredUsage(error)) return null;
  if (error.code === "rate_limited") return "rate_limited";
  if (error.code === "transient_capacity") return "transient_capacity";
  return "transient_provider";
}

type TerminalInferenceFailure = Pick<
  Parameters<CoordinatorRepository["failAttempt"]>[0],
  "terminalState" | "reasonCode"
>;

function terminalInferenceFailure(error: unknown): TerminalInferenceFailure {
  if (error instanceof EngineExecutionError) {
    if (isDegradedEngineFailureCode(error.code)) {
      return { terminalState: "degraded", reasonCode: error.code };
    }
    if (error.code === "invalid_output") {
      return { terminalState: "failed", reasonCode: "invalid_model_output" };
    }
    if (error.code === "cancelled") {
      return { terminalState: "cancelled", reasonCode: "execution_cancelled" };
    }
  }
  return { terminalState: "failed", reasonCode: "inference_failed" };
}

// Allow-list matches the CHECK constraint on attempts.operator_diagnostic.
const diagnosticEnumKeys = new Set([
  "code",
  "exit",
  "limit",
  "outcome",
  "phase",
  "reason",
  "signal",
  "state",
  "status",
  "structured",
  "subtype",
]);

// The alphabet bound only shapes the value. Secrecy comes from removing the three shapes that
// carry content: assigned values, absolute paths and opaque runs. Producers still redact first.
function sanitizeOperatorDiagnostic(diagnostic: string): string {
  return diagnostic
    .replace(/([A-Za-z_][A-Za-z0-9_.-]*)=([^\s]+)/gu, (match, key: string, value: string) =>
      // Numbers are always safe; a word survives only under a key known to carry an enum.
      /^[0-9]+$/u.test(value) ||
      (diagnosticEnumKeys.has(key.toLowerCase()) && /^[a-z_]{1,40}$/u.test(value))
        ? match
        : `${key}=(value)`,
    )
    .replace(/\/[^\s]*/gu, "(path)")
    .replace(/[A-Za-z0-9_+-]{40,}/gu, "(opaque)")
    .replace(/[^ A-Za-z0-9_=.:;/,()-]/gu, " ")
    .replace(/ {2,}/gu, " ")
    .trim()
    .slice(0, 256);
}

function engineFailureDetails(
  error: unknown,
  failureClass: "engine" | "storage",
): Omit<
  Parameters<CoordinatorRepository["failAttempt"]>[0],
  | "eventId"
  | "attemptId"
  | "runId"
  | "expectedVersion"
  | "observation"
  | "failureClass"
  | "terminalState"
  | "reasonCode"
  | "finishedAtMs"
> {
  if (!(error instanceof EngineExecutionError)) {
    // A storage failure is already distinguishable by result_persistence_failed.
    if (failureClass !== "engine") return {};
    // The class alone: an arbitrary message is untrusted text, and grom-log already carries it.
    const identity = sanitizeOperatorDiagnostic(errorIdentity(error));
    return {
      engineFailureCode: "coordinator_error",
      ...(identity.length === 0 ? {} : { operatorDiagnostic: identity }),
    };
  }
  // Contract validations throw invalid_output without their own diagnostic; in that case the failure
  // class can only be recovered from the controller-authored message after sanitization.
  const diagnostic = sanitizeOperatorDiagnostic(error.operatorDiagnostic ?? error.message);
  return {
    engineFailureCode: error.code,
    ...(diagnostic.length === 0 ? {} : { operatorDiagnostic: diagnostic }),
    ...(error.retryAfterMs === null ? {} : { providerRetryAfterMs: error.retryAfterMs }),
    ...(error.measuredUsage === null ? {} : { measuredUsage: { ...error.measuredUsage } }),
  };
}

export class RetryableInferenceError extends Error {
  readonly reasonCode: "transient_provider" | "transient_capacity" | "rate_limited";
  readonly retryAtMs: number;

  constructor(
    message: string,
    reasonCode: "transient_provider" | "transient_capacity" | "rate_limited",
    retryAtMs: number,
  ) {
    super(message);
    this.name = "RetryableInferenceError";
    this.reasonCode = reasonCode;
    this.retryAtMs = retryAtMs;
  }
}

class SynchronousWriteQueue {
  #tail: Promise<void> = Promise.resolve();

  enqueue<T>(write: () => T): Promise<T> {
    const result = this.#tail.then(write);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function errorIdentity(error: unknown, includeMessage = false): string {
  if (!(error instanceof Error)) return "Error";
  const code = (error as Error & { code?: unknown }).code;
  const identity = `${error.name}${typeof code === "string" ? `:${code}` : ""}`;
  return includeMessage ? `${identity}:${error.message}` : identity;
}

class RunCancelledError extends Error {
  constructor() {
    super("inference claim was cancelled");
    this.name = "RunCancelledError";
  }
}

const baseRetryBackoffMs = 1_000;
const retryLeaseMs = 300_000;

export class InferenceCoordinator {
  readonly #repository: CoordinatorRepository;
  readonly #now: () => number;
  readonly #wait: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly #writes = new SynchronousWriteQueue();

  constructor(
    repository: CoordinatorRepository,
    now: () => number = Date.now,
    options: { readonly wait?: (delayMs: number, signal: AbortSignal) => Promise<void> } = {},
  ) {
    this.#repository = repository;
    this.#now = now;
    this.#wait =
      options.wait ??
      ((delayMs, signal) =>
        new Promise((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, delayMs);
          function onAbort(): void {
            clearTimeout(timer);
            resolve();
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }));
  }

  async execute(
    command: ExecuteInference,
    inference: Inference,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<InferenceResult & { readonly runVersion: number }> {
    let claim = command;
    let claimed = await this.#claim(claim);

    for (;;) {
      const input = deepFreeze(structuredClone(claimed.input));
      this.#repository.assertDurableInferenceState({ runId: claim.runId });
      let result: InferenceResult;
      try {
        result = await inference(input, signal, {
          attemptId: claim.attemptId,
          attemptNumber: claim.attemptNumber,
        });
      } catch (error) {
        const reasonCode = retryReasonCode(error);
        if (reasonCode !== null && claim.attemptNumber < claimed.maxAttempts) {
          const next = await this.#scheduleRetry(claim, claimed, reasonCode, error, signal);
          if (next.kind === "retry") {
            claim = next.claim;
            claimed = next.claimed;
            continue;
          }
          // The successor attempt is durable; startup reconciliation owns it from here.
          if (next.kind === "abandoned") throw error;
        }
        await this.#failTerminally(claim, claimed.runVersion, error);
        throw error;
      }
      return await this.#complete(claim, claimed.runVersion, result);
    }
  }

  async #claim(command: ExecuteInference, signal?: AbortSignal): Promise<ClaimedAttempt> {
    const startedAtMs = this.#now();
    return await this.#writes.enqueue(() => {
      // Cancellation may land while this write waits its turn in the queue.
      if (signal?.aborted === true) throw new RunCancelledError();
      return command.claim === "initial"
        ? this.#repository.claimInitialAttempt({
            preparingEventId: randomUUID(),
            runningEventId: randomUUID(),
            attemptId: command.attemptId,
            runId: command.runId,
            attemptNumber: command.attemptNumber,
            expectedVersion: command.expectedVersion,
            observation: command.observation,
            startedAtMs,
          })
        : this.#repository.claimRetryAttempt({
            attemptId: command.attemptId,
            runId: command.runId,
            attemptNumber: command.attemptNumber,
            expectedVersion: command.expectedVersion,
            leaseOwner: command.leaseOwner,
            leaseExpiresAtMs: command.leaseExpiresAtMs,
            observation: command.observation,
            startedAtMs,
          });
    });
  }

  async #scheduleRetry(
    claim: ExecuteInference,
    claimed: ClaimedAttempt,
    reasonCode: "transient_provider" | "transient_capacity" | "rate_limited",
    error: unknown,
    signal: AbortSignal,
  ): Promise<
    | { kind: "retry"; claim: ExecuteInference; claimed: ClaimedAttempt }
    | { kind: "unscheduled" }
    | { kind: "abandoned" }
  > {
    if (signal.aborted) return { kind: "unscheduled" };
    const nextAttemptId = randomUUID();
    const atMs = this.#now();
    const delayMs = Math.min(
      baseRetryBackoffMs * 2 ** (claim.attemptNumber - 1),
      claimed.maxRetryBackoffMs,
    );
    let runVersion: number;
    try {
      runVersion = await this.#writes.enqueue(() => {
        // Cancellation may land while this write waits its turn in the queue.
        if (signal.aborted) throw new RunCancelledError();
        return this.#repository.scheduleRunRetry({
          eventId: randomUUID(),
          runId: claim.runId,
          expectedVersion: claimed.runVersion,
          observation: claim.observation,
          attemptId: claim.attemptId,
          nextAttemptId,
          reasonCode,
          retryAtMs: atMs + delayMs,
          atMs,
          ...engineFailureDetails(error, "engine"),
        });
      });
    } catch {
      return { kind: "unscheduled" };
    }
    await this.#wait(delayMs, signal);
    if (signal.aborted) return await this.#cancelSuccessor(claim, nextAttemptId, runVersion);
    const next: ExecuteInference = {
      claim: "retry",
      runId: claim.runId,
      attemptId: nextAttemptId,
      attemptNumber: claim.attemptNumber + 1,
      expectedVersion: runVersion,
      observation: claim.observation,
      leaseOwner: `coordinator-retry:${nextAttemptId}`,
      leaseExpiresAtMs: this.#now() + retryLeaseMs,
    };
    try {
      return { kind: "retry", claim: next, claimed: await this.#claim(next, signal) };
    } catch (claimError) {
      if (claimError instanceof RunCancelledError) {
        return await this.#cancelSuccessor(claim, nextAttemptId, runVersion);
      }
      throw claimError;
    }
  }

  // A cancelled run must not hold its slot until the next process start.
  async #cancelSuccessor(
    claim: ExecuteInference,
    attemptId: string,
    expectedVersion: number,
  ): Promise<{ kind: "abandoned" }> {
    try {
      await this.#writes.enqueue(() =>
        this.#repository.cancelQueuedRetry({
          eventId: randomUUID(),
          attemptId,
          runId: claim.runId,
          expectedVersion,
          observation: claim.observation,
          reasonCode: "shutdown",
          finishedAtMs: this.#now(),
        }),
      );
    } catch {
      // Startup reconciliation remains the backstop when in-process resolution loses the race.
    }
    return { kind: "abandoned" };
  }

  async #failTerminally(
    claim: ExecuteInference,
    runVersion: number,
    error: unknown,
  ): Promise<void> {
    if (error instanceof RetryableInferenceError) {
      try {
        await this.#writes.enqueue(() =>
          this.#repository.scheduleRunRetry({
            eventId: randomUUID(),
            runId: claim.runId,
            expectedVersion: runVersion,
            observation: claim.observation,
            attemptId: claim.attemptId,
            nextAttemptId: randomUUID(),
            reasonCode: error.reasonCode,
            retryAtMs: error.retryAtMs,
            atMs: this.#now(),
          }),
        );
        return;
      } catch (persistenceError) {
        try {
          await this.#recordFailure(
            claim,
            runVersion,
            "engine",
            "failed",
            "inference_failed",
            error,
          );
        } catch (terminalError) {
          throw new AggregateError(
            [error, persistenceError, terminalError],
            "transient inference failed and neither retry nor terminal state could be persisted",
          );
        }
        throw new AggregateError(
          [error, persistenceError],
          "transient inference retry was rejected and the run was failed",
        );
      }
    }
    const terminal = terminalInferenceFailure(error);
    await this.#recordFailure(
      claim,
      runVersion,
      "engine",
      terminal.terminalState,
      terminal.reasonCode,
      error,
    );
  }

  async #complete(
    claim: ExecuteInference,
    runVersion: number,
    result: InferenceResult,
  ): Promise<InferenceResult & { readonly runVersion: number }> {
    try {
      await this.#writes.enqueue(() =>
        this.#repository.completeAttempt({
          eventId: randomUUID(),
          attemptId: claim.attemptId,
          runId: claim.runId,
          expectedVersion: runVersion,
          observation: claim.observation,
          resultDigest: result.resultDigest,
          finishedAtMs: this.#now(),
        }),
      );
    } catch (error) {
      await this.#recordFailure(
        claim,
        runVersion,
        "storage",
        "failed",
        "result_persistence_failed",
        error,
      );
      throw error;
    }
    return { ...result, runVersion: runVersion + 1 };
  }

  async #recordFailure(
    command: ExecuteInference,
    runVersion: number,
    failureClass: "engine" | "storage",
    terminalState: "degraded" | "failed" | "cancelled",
    reasonCode: Parameters<CoordinatorRepository["failAttempt"]>[0]["reasonCode"],
    originalError: unknown,
  ): Promise<void> {
    try {
      await this.#writes.enqueue(() =>
        this.#repository.failAttempt({
          eventId: randomUUID(),
          attemptId: command.attemptId,
          runId: command.runId,
          expectedVersion: runVersion,
          observation: command.observation,
          failureClass,
          terminalState,
          reasonCode,
          ...engineFailureDetails(originalError, failureClass),
          finishedAtMs: this.#now(),
        }),
      );
    } catch (persistenceError) {
      const aggregate = new AggregateError(
        [originalError, persistenceError],
        "inference failed and its failure record could not be persisted",
      );
      (aggregate as AggregateError & { operatorDiagnostic: string }).operatorDiagnostic =
        `original=${errorIdentity(originalError)} persistence=${errorIdentity(persistenceError, true)}`;
      throw aggregate;
    }
  }
}
