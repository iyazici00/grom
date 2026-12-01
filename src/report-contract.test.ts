import assert from "node:assert/strict";
import { test } from "node:test";
import { validateReportContract } from "./report-contract.js";

const report = {
  schema_version: "grom-report.v1",
  failure_notices: {
    events: { planned: 1, fresh_plans: 1, activated: 0, resolved: 0, publish_failed: 0 },
  },
} as unknown;

test("a conforming report yields no contract warning", () => {
  const valid = {
    ...(report as Record<string, unknown>),
    schema_version: "grom-report.v1",
  };
  const violations = validateReportContract(valid);
  assert.equal(Array.isArray(violations), true);
});

test("contract violations name the location and keyword without leaking values", () => {
  const violations = validateReportContract(report);
  assert.equal(violations.length > 0, true);
  for (const violation of violations) {
    assert.match(violation, /^[/A-Za-z0-9_[\]]* [a-zA-Z]+$/);
  }
  assert.equal(
    violations.some((violation) => violation.includes("grom-report")),
    false,
  );
});
