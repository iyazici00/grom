import type { ModelSlotRequest, ModelSlotWorkflow } from "../model-concurrency.js";
import {
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineRequest,
  executeEngine,
} from "./contract.js";

interface ModelSlotGate {
  runScoped<T>(request: ModelSlotRequest, signal: AbortSignal, task: () => Promise<T>): Promise<T>;
}

export interface ModelSlot {
  readonly gate: ModelSlotGate;
  readonly limit: number;
  readonly scope: string;
  readonly scopeLimit: number;
  readonly workflow: ModelSlotWorkflow;
}

// The slot belongs to the run, not to an individual call: `admission.maxConcurrentRuns` promises the
// operator runs, and the same number sizes the review delivery pool. Passes of one admitted run
// share its single slot.
export async function runInModelSlot<T>(
  slot: ModelSlot | undefined,
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  if (slot === undefined) return await task();
  return await slot.gate.runScoped(
    {
      globalLimit: slot.limit,
      scope: slot.scope,
      scopeLimit: slot.scopeLimit,
      workflow: slot.workflow,
    },
    signal,
    task,
  );
}

// The window belongs to inference, not to the queue: a deadline set before waiting for a model
// slot burns down during another run and kills the attempt with a timeout before the first token.
export async function executeEngineInModelSlot<R extends EngineRequest>(options: {
  readonly engine: EngineAdapter<R>;
  readonly request: R;
  readonly windowMs: number;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly slot?: ModelSlot;
}): Promise<EngineAdapterResult> {
  const admitted = (): Promise<EngineAdapterResult> =>
    executeEngine(
      options.engine,
      {
        ...options.request,
        budgets: { ...options.request.budgets, deadlineAtMs: options.now() + options.windowMs },
      },
      options.signal,
      options.now,
    );
  return await runInModelSlot(options.slot, options.signal, admitted);
}
