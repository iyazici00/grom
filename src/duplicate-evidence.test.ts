import assert from "node:assert/strict";
import test from "node:test";
import { boundedDuplicateCandidates } from "./duplicate-evidence.js";

test("duplicate evidence is bounded to exact or normalized title matches", () => {
  assert.deepEqual(
    boundedDuplicateCandidates("Fix: stale run", [
      { number: 1, title: "Fix: stale run" },
      { number: 2, title: "fix stale run" },
      { number: 3, title: "Fix another run" },
    ]),
    [
      { issue_number: 1, match: "exact_title" },
      { issue_number: 2, match: "normalized_title" },
    ],
  );
});
