import assert from "node:assert/strict";
import test from "node:test";
import {
  assertDeliveryTransition,
  planRunRetry,
  planRunTransition,
  type RunState,
  type RunTransitionInput,
} from "./state-machines.js";

test("execution_cancelled is a cancelled reason and no other terminal state accepts it", () => {
  assert.equal(
    planRunTransition({
      from: "running",
      to: "cancelled",
      reasonCode: "execution_cancelled",
      atMs: 1,
    }).reasonCode,
    "execution_cancelled",
  );
  for (const to of ["superseded", "degraded", "failed"] as const) {
    assert.throws(
      () => planRunTransition({ from: "running", to, reasonCode: "execution_cancelled", atMs: 1 }),
      /requires reason/,
    );
  }
  assert.throws(
    () =>
      planRunTransition({ from: "running", to: "cancelled", reasonCode: "stale_head", atMs: 1 }),
    /requires reason/,
  );
});

test("a pending delivery is classified exactly once", () => {
  for (const disposition of ["duplicate", "ignored", "coalesced", "admitted"] as const) {
    assert.doesNotThrow(() => assertDeliveryTransition("pending", disposition));
    assert.throws(() => assertDeliveryTransition(disposition, "admitted"), /terminal/);
  }
});

const normalTransitions: ReadonlyArray<readonly [RunState, RunState]> = [
  ["queued", "preparing"],
  ["preparing", "running"],
  ["running", "validating"],
  ["validating", "publishing"],
  ["publishing", "completed"],
];

test("run happy path accepts only adjacent progress transitions", () => {
  for (const [from, to] of normalTransitions) {
    assert.deepEqual(planRunTransition({ from, to, atMs: 100 }), {
      from,
      to,
      reasonCode: null,
      retryAfterMs: null,
      availableAtMs: null,
      completedAtMs: to === "completed" ? 100 : null,
    });
  }
  for (const transition of [
    { from: "queued", to: "running", atMs: 100 },
    { from: "validating", to: "completed", atMs: 100 },
    { from: "running", to: "running", atMs: 100 },
  ] satisfies RunTransitionInput[]) {
    assert.throws(() => planRunTransition(transition), /invalid run transition/);
  }
});

test("run transition matrix rejects every unspecified edge", () => {
  const states = [
    "queued",
    "preparing",
    "running",
    "validating",
    "publishing",
    "completed",
    "superseded",
    "degraded",
    "failed",
    "cancelled",
  ] as const;
  const progress = new Set([
    "queued:preparing",
    "preparing:running",
    "running:validating",
    "validating:publishing",
    "publishing:completed",
  ]);
  const abnormalReason = {
    superseded: "stale_head",
    degraded: "provider_unavailable",
    failed: "internal_error",
    cancelled: "operator_cancelled",
  } as const;
  const active = new Set<RunState>(["queued", "preparing", "running", "validating", "publishing"]);

  for (const from of states) {
    for (const to of states) {
      const key = `${from}:${to}`;
      if (progress.has(key)) {
        assert.doesNotThrow(() => planRunTransition({ from, to, atMs: 100 }), key);
      } else if (active.has(from) && to in abnormalReason) {
        const terminal = to as keyof typeof abnormalReason;
        assert.doesNotThrow(
          () =>
            planRunTransition({
              from,
              to: terminal,
              reasonCode: abnormalReason[terminal],
              atMs: 100,
            }),
          key,
        );
      } else {
        assert.throws(() => planRunTransition({ from, to, atMs: 100 }), /./, key);
      }
    }
  }
});

test("stale and terminal transitions require their machine-readable reasons", () => {
  for (const from of ["queued", "preparing", "running", "validating", "publishing"] as const) {
    assert.equal(
      planRunTransition({ from, to: "superseded", reasonCode: "stale_head", atMs: 100 })
        .completedAtMs,
      100,
    );
  }
  assert.doesNotThrow(() =>
    planRunTransition({
      from: "running",
      to: "degraded",
      reasonCode: "provider_unavailable",
      atMs: 100,
    }),
  );
  assert.doesNotThrow(() =>
    planRunTransition({
      from: "running",
      to: "degraded",
      reasonCode: "transient_capacity",
      atMs: 100,
    }),
  );
  assert.deepEqual(
    planRunTransition({
      from: "running",
      to: "degraded",
      reasonCode: "rate_limited",
      retryAfterMs: 600,
      atMs: 100,
    }),
    {
      from: "running",
      to: "degraded",
      reasonCode: "rate_limited",
      retryAfterMs: 600,
      availableAtMs: null,
      completedAtMs: 100,
    },
  );
  assert.throws(
    () =>
      planRunTransition({
        from: "running",
        to: "failed",
        reasonCode: "internal_error",
        retryAfterMs: 600,
        atMs: 100,
      }),
    /only a degraded terminal transition/,
  );
  assert.doesNotThrow(() =>
    planRunTransition({
      from: "validating",
      to: "failed",
      reasonCode: "invalid_model_output",
      atMs: 100,
    }),
  );
  assert.throws(
    () => planRunTransition({ from: "running", to: "superseded", atMs: 100 }),
    /reason stale_head/,
  );
  assert.throws(
    () =>
      planRunTransition({
        from: "completed",
        to: "superseded",
        reasonCode: "stale_head",
        atMs: 100,
      }),
    /terminal/,
  );
});

test("bounded retry keeps the run running and schedules its next attempt", () => {
  assert.deepEqual(
    planRunRetry({
      state: "running",
      reasonCode: "transient_provider",
      retryAtMs: 600,
      atMs: 100,
    }),
    {
      from: "running",
      to: "running",
      reasonCode: "transient_provider",
      retryAfterMs: 600,
      availableAtMs: 600,
      completedAtMs: null,
    },
  );
  assert.throws(
    () =>
      planRunRetry({
        state: "running",
        reasonCode: "provider_unavailable",
        retryAtMs: 600,
        atMs: 100,
      }),
    /retryable machine-readable reason/,
  );
  assert.throws(
    () =>
      planRunRetry({
        state: "running",
        reasonCode: "transient_provider",
        retryAtMs: 99,
        atMs: 100,
      }),
    /before transition time/,
  );
});
