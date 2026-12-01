// The model gate scope is minted here by a single function: the wait journal also reads its format,
// so three independent literals would silently drift apart.
export function modelSlotScope(installationId: string, repositoryId: string): string {
  return `${installationId}:${repositoryId}`;
}

export function modelSlotScopeRepositoryId(scope: string): string {
  return scope.slice(scope.indexOf(":") + 1);
}

// The wait outcome is journaled alongside admission: the longer a run waits in the queue, the more
// likely a new revision supersedes it, so a journal of only successful waits would lose the tail.
export type ModelSlotWaitOutcome = "admitted" | "aborted";

// Consumers hold slots at different granularity (review per run, triage per call), so the workflow
// is journaled with the wait: otherwise the histogram cannot be split by who owns the shortage.
export type ModelSlotWorkflow = "pull_request_review" | "issue_triage" | "issue_specification";

export interface ModelSlotRequest {
  readonly globalLimit: number;
  readonly scope: string;
  readonly scopeLimit: number;
  readonly workflow: ModelSlotWorkflow;
}

export interface ModelSlotWait {
  readonly scope: string;
  readonly workflow: ModelSlotWorkflow;
  readonly waitedMs: number;
  readonly outcome: ModelSlotWaitOutcome;
}

export class ModelConcurrencyGate {
  #active = 0;
  readonly #activeByScope = new Map<string, number>();
  readonly #waiters: Array<() => void> = [];
  readonly #now: () => number;
  readonly #onWaited: ((wait: ModelSlotWait) => void) | undefined;

  constructor(
    options: {
      readonly now?: () => number;
      // Slot wait is the only run delay owned by neither the provider nor GitHub.
      // Without it, the operator picks the ceiling blindly.
      readonly onWaited?: (wait: ModelSlotWait) => void;
    } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#onWaited = options.onWaited;
  }

  async runScoped<T>(
    request: ModelSlotRequest,
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T> {
    const { globalLimit, scope, scopeLimit, workflow } = request;
    if (
      !Number.isSafeInteger(globalLimit) ||
      globalLimit < 1 ||
      !Number.isSafeInteger(scopeLimit) ||
      scopeLimit < 1 ||
      scope.length === 0
    ) {
      throw new Error("model concurrency limit or scope is invalid");
    }
    const waitStartedAtMs = this.#now();
    let waited = false;
    const journalWait = (outcome: ModelSlotWaitOutcome): void => {
      if (waited) {
        this.#onWaited?.({
          scope,
          workflow,
          waitedMs: Math.max(0, this.#now() - waitStartedAtMs),
          outcome,
        });
      }
    };
    try {
      while (this.#active >= globalLimit || (this.#activeByScope.get(scope) ?? 0) >= scopeLimit) {
        waited = true;
        await new Promise<void>((resolve, reject) => {
          const wake = () => {
            signal.removeEventListener("abort", abort);
            resolve();
          };
          const abort = () => {
            const index = this.#waiters.indexOf(wake);
            if (index >= 0) this.#waiters.splice(index, 1);
            reject(signal.reason ?? new Error("model concurrency wait aborted"));
          };
          this.#waiters.push(wake);
          signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (signal.aborted) throw signal.reason ?? new Error("model run aborted");
    } catch (error) {
      journalWait("aborted");
      throw error;
    }
    journalWait("admitted");
    this.#active += 1;
    this.#activeByScope.set(scope, (this.#activeByScope.get(scope) ?? 0) + 1);
    try {
      return await task();
    } finally {
      this.#active -= 1;
      const remaining = (this.#activeByScope.get(scope) ?? 1) - 1;
      if (remaining === 0) this.#activeByScope.delete(scope);
      else this.#activeByScope.set(scope, remaining);
      for (const wake of this.#waiters.splice(0)) wake();
    }
  }
}
