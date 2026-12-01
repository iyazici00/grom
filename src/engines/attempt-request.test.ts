import assert from "node:assert/strict";
import test from "node:test";
import { attemptScopedRequest } from "./contract.js";

const base = {
  invocationId: "run-1:invocation:1",
  attemptId: "attempt-1",
  attemptNumber: 1,
  idempotencyKey: "review:1:2:3:head:run-1",
  runId: "run-1",
};

test("the first attempt keeps its original identity", () => {
  assert.deepEqual(attemptScopedRequest(base, { attemptId: "attempt-1", attemptNumber: 1 }), base);
});

test("a later attempt reserves a distinct invocation without moving the idempotency key", () => {
  const retried = attemptScopedRequest(base, { attemptId: "attempt-2", attemptNumber: 2 });
  assert.equal(retried.invocationId, "run-1:invocation:1:attempt:2");
  assert.equal(retried.attemptId, "attempt-2");
  assert.equal(retried.attemptNumber, 2);
  assert.equal(retried.idempotencyKey, base.idempotencyKey);
  assert.notEqual(retried.invocationId, base.invocationId);
});

// A durable retry needs a fresh time window so it cannot inherit an almost expired deadline.
test("a later attempt rearms the operational window", () => {
  const withBudgets = { ...base, budgets: { deadlineAtMs: 500, maxOutputBytes: 1 } };
  const retried = attemptScopedRequest(
    withBudgets,
    { attemptId: "attempt-2", attemptNumber: 2 },
    { nowMs: 900, windowMs: 400 },
  );
  assert.equal(retried.budgets.deadlineAtMs, 1_300);
  assert.equal(retried.budgets.maxOutputBytes, 1);
  assert.deepEqual(
    attemptScopedRequest(
      withBudgets,
      { attemptId: "attempt-1", attemptNumber: 1 },
      { nowMs: 900, windowMs: 400 },
    ),
    withBudgets,
  );
});
