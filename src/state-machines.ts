type DeliveryDisposition = "duplicate" | "ignored" | "coalesced" | "admitted";
type DeliveryState = "pending" | DeliveryDisposition;

export type RunState =
  | "queued"
  | "preparing"
  | "running"
  | "validating"
  | "publishing"
  | "completed"
  | "superseded"
  | "degraded"
  | "failed"
  | "cancelled";

export type RunReasonCode =
  | "stale_head"
  | "stale_base"
  | "stale_policy"
  | "stale_revision"
  | "target_ineligible"
  | "transient_provider"
  | "transient_capacity"
  | "rate_limited"
  | "quota_unreadable"
  | "budget_exhausted"
  | "provider_unavailable"
  | "invalid_model_output"
  | "operator_cancelled"
  | "shutdown"
  | "execution_cancelled"
  | "publication_failed"
  | "inference_failed"
  | "result_persistence_failed"
  | "internal_error";

export interface RunTransitionInput {
  readonly from: RunState;
  readonly to: RunState;
  readonly reasonCode?: RunReasonCode;
  readonly retryAfterMs?: number;
  readonly availableAtMs?: number;
  readonly atMs: number;
}

interface RunTransitionPlan {
  readonly from: RunState;
  readonly to: RunState;
  readonly reasonCode: RunReasonCode | null;
  readonly retryAfterMs: number | null;
  readonly availableAtMs: number | null;
  readonly completedAtMs: number | null;
}

interface RunRetryInput {
  readonly state: RunState;
  readonly reasonCode: RunReasonCode;
  readonly retryAtMs: number;
  readonly atMs: number;
}

export const terminalRunStates = new Set<RunState>([
  "completed",
  "superseded",
  "degraded",
  "failed",
  "cancelled",
]);

const progressTargets: Partial<Record<RunState, RunState>> = {
  queued: "preparing",
  preparing: "running",
  running: "validating",
  validating: "publishing",
  publishing: "completed",
};

export const terminalReasons: Readonly<
  Record<"superseded" | "degraded" | "failed" | "cancelled", ReadonlySet<RunReasonCode>>
> = {
  superseded: new Set([
    "stale_head",
    "stale_base",
    "stale_policy",
    "stale_revision",
    "target_ineligible",
  ]),
  degraded: new Set<RunReasonCode>([...degradedEngineFailureCodes, "quota_unreadable"]),
  failed: new Set([
    "provider_unavailable",
    "invalid_model_output",
    "publication_failed",
    "inference_failed",
    "result_persistence_failed",
    "internal_error",
  ]),
  cancelled: new Set(["operator_cancelled", "shutdown", "execution_cancelled"]),
};

export function assertDeliveryTransition(from: DeliveryState, to: DeliveryDisposition): void {
  if (from !== "pending") {
    throw new Error(`delivery disposition ${from} is terminal`);
  }
  if (to === undefined) throw new Error("delivery disposition is required");
}

function requireTimestamp(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
}

export function planRunRetry(input: RunRetryInput): RunTransitionPlan {
  requireTimestamp(input.atMs, "atMs");
  requireTimestamp(input.retryAtMs, "retryAtMs");
  if (input.state !== "running") {
    throw new Error("only a running run can schedule an inference retry");
  }
  if (
    input.reasonCode !== "transient_provider" &&
    input.reasonCode !== "transient_capacity" &&
    input.reasonCode !== "rate_limited"
  ) {
    throw new Error("retry requires a retryable machine-readable reason");
  }
  if (input.retryAtMs < input.atMs) {
    throw new Error("retry availability cannot be before transition time");
  }
  return {
    from: input.state,
    to: input.state,
    reasonCode: input.reasonCode,
    retryAfterMs: input.retryAtMs,
    availableAtMs: input.retryAtMs,
    completedAtMs: null,
  };
}

export function planRunTransition(input: RunTransitionInput): RunTransitionPlan {
  requireTimestamp(input.atMs, "atMs");
  if (terminalRunStates.has(input.from)) {
    throw new Error(`run state ${input.from} is terminal`);
  }
  const progressTarget = progressTargets[input.from];
  if (progressTarget === input.to) {
    if (
      input.reasonCode !== undefined ||
      input.retryAfterMs !== undefined ||
      input.availableAtMs !== undefined
    ) {
      throw new Error("normal progress transition cannot contain failure or retry metadata");
    }
    return {
      from: input.from,
      to: input.to,
      reasonCode: null,
      retryAfterMs: null,
      availableAtMs: null,
      completedAtMs: input.to === "completed" ? input.atMs : null,
    };
  }

  if (
    input.to === "superseded" ||
    input.to === "degraded" ||
    input.to === "failed" ||
    input.to === "cancelled"
  ) {
    const allowedReasons = terminalReasons[input.to];
    if (input.reasonCode === undefined || !allowedReasons.has(input.reasonCode)) {
      const reasons = [...allowedReasons].join(", ");
      throw new Error(`run state ${input.to} requires reason ${reasons}`);
    }
    if (input.retryAfterMs !== undefined) {
      requireTimestamp(input.retryAfterMs, "retryAfterMs");
    }
    if (
      input.availableAtMs !== undefined ||
      (input.retryAfterMs !== undefined && input.to !== "degraded")
    ) {
      throw new Error("only a degraded terminal transition can contain retry_after");
    }
    return {
      from: input.from,
      to: input.to,
      reasonCode: input.reasonCode,
      retryAfterMs: input.to === "degraded" ? (input.retryAfterMs ?? null) : null,
      availableAtMs: null,
      completedAtMs: input.atMs,
    };
  }

  throw new Error(`invalid run transition ${input.from} -> ${input.to}`);
}
import { degradedEngineFailureCodes } from "./engines/contract.js";
