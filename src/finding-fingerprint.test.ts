import assert from "node:assert/strict";
import test from "node:test";
import { normalizedFindingFingerprint } from "./finding-fingerprint.js";
import type { ReviewFindingV5 } from "./review-validation.js";

const scope = {
  installationId: "10",
  repositoryId: "20",
  subjectNumber: 7,
} as const;

function finding(location: ReviewFindingV5["location"]): ReviewFindingV5 {
  return {
    severity: "high",
    actionability: "required",
    category: "policy",
    title: "Distinct anchor",
    body: "The configured invariant is not enforced.",
    location,
    suggestion: "Enforce the exact invariant.",
    confidence: 0.98,
  };
}

// Digests derived independently from the documented preimage, not from this module:
// sha256 over {installationId,repositoryId,subjectNumber,category,location,claim} in that key order.
test("recorded fingerprint bytes stay stable for every location type", () => {
  const cases: [ReviewFindingV5["location"], string][] = [
    [
      { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
      "sha256:6f2074de577794f542dbb5234b7e8dd5862379e1c4aa6352513bb0aa2bbc6bb6",
    ],
    [
      { type: "file", path: "src/recovery.ts", line: 15 },
      "sha256:27c0ad03e596d83aa20eef95b6f4d516e79ea8a016e656d2fe2de63d5fc12512",
    ],
    [
      { type: "pull_request", field: "title" },
      "sha256:d7b5c668576464266ad8d37b7ff790bcb67af2106720cbd525f6b31d6bad49a3",
    ],
    [
      { type: "repository", rule: "required-checks" },
      "sha256:e6f64ff7f828a1e767ea4ce4a265ca45c19559c7489edbc442ab7f26da65c4b6",
    ],
  ];
  for (const [location, expected] of cases) {
    assert.equal(
      normalizedFindingFingerprint({ ...scope, finding: finding(location) }),
      expected,
      `${location.type} fingerprints are persisted across review rounds; changing these bytes discards every recorded disposition`,
    );
  }
});

test("non-file finding fingerprints retain pull request fields and repository rules", () => {
  const fingerprint = (location: ReviewFindingV5["location"]) =>
    normalizedFindingFingerprint({ ...scope, finding: finding(location) });

  assert.notEqual(
    fingerprint({ type: "pull_request", field: "title" }),
    fingerprint({ type: "pull_request", field: "body" }),
  );
  assert.notEqual(
    fingerprint({ type: "repository", rule: "required-checks" }),
    fingerprint({ type: "repository", rule: "protected-main" }),
  );
});
