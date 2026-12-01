import assert from "node:assert/strict";
import test from "node:test";
import {
  ModelConcurrencyGate,
  type ModelSlotRequest,
  type ModelSlotWorkflow,
  modelSlotScope,
  modelSlotScopeRepositoryId,
} from "./model-concurrency.js";

const review = (scope: string, limits = 1): ModelSlotRequest => ({
  globalLimit: limits,
  scope,
  scopeLimit: limits,
  workflow: "pull_request_review",
});

test("shared model gate honors the strictest configured subject limit", async () => {
  const gate = new ModelConcurrencyGate();
  let active = 0;
  let peak = 0;
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const task = () =>
    gate.runScoped(review("repository"), new AbortController().signal, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await blocked;
      active -= 1;
    });
  const first = task();
  const second = task();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 1);
  release?.();
  await Promise.all([first, second]);
  assert.equal(peak, 1);
});

// Model slot wait time is separate from provider and GitHub latency. Logging it helps operators
// tune admission.maxConcurrentRuns in units of runs.
test("a run that waited for the model slot reports how long it waited", async () => {
  let clock = 1_000;
  const waits: { readonly scope: string; readonly waitedMs: number; readonly outcome: string }[] =
    [];
  const gate = new ModelConcurrencyGate({
    now: () => clock,
    onWaited: ({ scope, waitedMs, outcome }) => waits.push({ scope, waitedMs, outcome }),
  });
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = gate.runScoped(review("1:2"), new AbortController().signal, async () => {
    await blocked;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const queued = gate.runScoped(review("1:2"), new AbortController().signal, async () => {});
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(waits, []);
  clock = 31_000;
  release?.();
  await Promise.all([holder, queued]);
  assert.deepEqual(waits, [{ scope: "1:2", waitedMs: 30_000, outcome: "admitted" }]);
});

// Supersession cancels queued runs too. LiveReviewProcessor aborts the run controller when a new
// revision arrives, and the log must preserve the time spent waiting.
test("a wait cut short by cancellation arrives with its own outcome", async () => {
  let clock = 1_000;
  const waits: { readonly waitedMs: number; readonly outcome: string }[] = [];
  const gate = new ModelConcurrencyGate({
    now: () => clock,
    onWaited: ({ waitedMs, outcome }) => waits.push({ waitedMs, outcome }),
  });
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = gate.runScoped(review("1:2"), new AbortController().signal, async () => {
    await blocked;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const superseded = new AbortController();
  const queued = gate.runScoped(review("1:2"), superseded.signal, async () => {});
  await new Promise((resolve) => setImmediate(resolve));

  clock = 2_821_000;
  superseded.abort(new Error("superseded by a newer pull request delivery"));
  await assert.rejects(queued, /superseded by a newer pull request delivery/);
  assert.deepEqual(waits, [{ waitedMs: 2_820_000, outcome: "aborted" }]);
  release?.();
  await holder;
});

test("a run admitted at once is never journaled as a wait", async () => {
  const waits: number[] = [];
  const gate = new ModelConcurrencyGate({ onWaited: ({ waitedMs }) => waits.push(waitedMs) });
  await gate.runScoped(review("1:2", 2), new AbortController().signal, async () => {});
  assert.deepEqual(waits, []);
});

// Triage enters the gate twice and review enters it once for all passes. The log needs the workflow
// name to identify which run waited.
test("a journaled wait names the workflow that waited for the slot", async () => {
  const waits: string[] = [];
  const gate = new ModelConcurrencyGate({ onWaited: ({ workflow }) => waits.push(workflow) });
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = gate.runScoped(review("1:2"), new AbortController().signal, async () => {
    await blocked;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const phases: readonly ModelSlotWorkflow[] = ["issue_triage", "issue_specification"];
  const queued = phases.map((workflow) =>
    gate.runScoped(
      { globalLimit: 1, scope: "1:2", scopeLimit: 1, workflow },
      new AbortController().signal,
      async () => {},
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  release?.();
  await Promise.all([holder, ...queued]);
  assert.deepEqual(waits, ["issue_triage", "issue_specification"]);
});

test("the model slot scope is minted and read by the same contract", () => {
  assert.equal(modelSlotScopeRepositoryId(modelSlotScope("77", "200000004")), "200000004");
});
