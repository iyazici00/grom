import assert from "node:assert/strict";
import test from "node:test";
import { evaluateReviewRun, type ReviewEvalOracle } from "./review-eval.js";
import type { ReviewEvidenceV5, ReviewFindingV5 } from "./review-validation.js";

const digest = (value: string): string => `sha256:${value.repeat(64).slice(0, 64)}`;

const oracle: ReviewEvalOracle = {
  id: "unchanged-consumer",
  requiredObservations: [{ source: "src/consumer.ts", provenanceClass: "repository_observation" }],
  requiredFindingTerms: [["src/consumer.ts", "unsupported value"]],
};

const evidence: ReviewEvidenceV5 = {
  provenance_class: "repository_observation",
  claim: "The unchanged consumer rejects the new value.",
  source: "src/consumer.ts",
  content_digest: digest("a"),
};

const finding: ReviewFindingV5 = {
  severity: "high",
  actionability: "required",
  category: "correctness",
  title: "The unchanged consumer receives an unsupported value",
  body: "src/consumer.ts rejects the value added by this PR. The request fails after successful validation.",
  location: { type: "file", path: "src/consumer.ts", line: 17 },
  suggestion: "Update the consumer contract with the producer.",
  confidence: 0.99,
  evidence: [evidence],
};

test("repo-wide eval requires both the semantic finding and an observed unchanged source", () => {
  const missingObservation = evaluateReviewRun({
    oracle,
    findings: [finding],
    observations: [],
    repositoryFiles: [evidence.source],
  });
  assert.equal(missingObservation.passed, false);
  assert.deepEqual(
    missingObservation.failures.map(({ code }) => code),
    ["required_observation_missing", "finding_evidence_unobserved"],
  );

  const observed = evaluateReviewRun({
    oracle,
    findings: [finding],
    observations: [
      {
        source: evidence.source,
        contentDigest: evidence.content_digest,
        provenanceClass: evidence.provenance_class,
        support: "supports",
      },
    ],
    repositoryFiles: [evidence.source],
  });
  assert.deepEqual(observed, { passed: true, failures: [] });
});

test("a finding cannot cite a repository file with a different observed digest", () => {
  const result = evaluateReviewRun({
    oracle: { ...oracle, requiredObservations: [] },
    findings: [finding],
    observations: [
      {
        source: evidence.source,
        contentDigest: digest("b"),
        provenanceClass: evidence.provenance_class,
        support: "supports",
      },
    ],
    repositoryFiles: [evidence.source],
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, [
    {
      code: "finding_evidence_unobserved",
      detail: "unchanged-consumer:finding[1]:src/consumer.ts",
    },
  ]);
});

test("fixed twins fail when a model invents findings", () => {
  const result = evaluateReviewRun({
    oracle: {
      id: "fixed-consumer",
      requiredObservations: [],
      requiredFindingTerms: [],
      maximumFindings: 0,
    },
    findings: [finding],
    observations: [],
  });
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(({ code }) => code === "finding_limit_exceeded"));
});

test("a fixed twin rejects the target defect but permits a different real finding", () => {
  const result = evaluateReviewRun({
    oracle: {
      id: "fixed-consumer",
      requiredObservations: [],
      requiredFindingTerms: [],
      forbiddenFindingTerms: [["unsupported value", "rejects"]],
    },
    findings: [
      { ...finding, title: "Missing regression test", body: "No test covers the new branch." },
    ],
    observations: [],
  });
  assert.deepEqual(result, { passed: true, failures: [] });
});

test("a clean-looking result fails when the agent exhausted its investigation budget", () => {
  const result = evaluateReviewRun({
    oracle: { ...oracle, requiredObservations: [], requiredFindingTerms: [] },
    findings: [],
    observations: [],
    analysisCondition: "budget_exhausted",
  });
  assert.deepEqual(result.failures, [
    { code: "analysis_incomplete", detail: "unchanged-consumer:budget_exhausted" },
  ]);
});

test("virtual context sources do not pretend to be repository files", () => {
  const virtualEvidence = { ...evidence, source: "context-manifest.v1" };
  const result = evaluateReviewRun({
    oracle: { ...oracle, requiredObservations: [] },
    findings: [{ ...finding, evidence: [virtualEvidence] }],
    observations: [],
  });
  assert.ok(!result.failures.some(({ code }) => code === "finding_evidence_unobserved"));
});

test("required finding terms are checked inside one finding", () => {
  const result = evaluateReviewRun({
    oracle: {
      ...oracle,
      requiredObservations: [],
      requiredFindingTerms: [["src/consumer.ts", "registry"]],
    },
    findings: [
      { ...finding, title: "Consumer changed", body: "src/consumer.ts is affected." },
      {
        ...finding,
        title: "Registry is stale",
        body: "The registry misses the new value.",
        location: { type: "file", path: "src/registry.ts", line: 3 },
      },
    ],
    observations: [],
    initialSources: [{ source: evidence.source, contentDigest: evidence.content_digest }],
  });
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(({ code }) => code === "required_finding_missing"));
});

test("an oracle term accepts any spelling of the same named mechanism", () => {
  const run = (terms: readonly (readonly string[])[]) =>
    evaluateReviewRun({
      oracle: { ...oracle, requiredObservations: [], requiredFindingTerms: terms },
      findings: [
        {
          ...finding,
          title: "Retry exceeds the 24-hour Idempotency-Key lifetime",
          body: "Key window is not checked.",
        },
      ],
      observations: [],
    });
  assert.equal(run([["replay|idempotency", "24"]]).passed, true);
  assert.equal(run([["replay-window", "24"]]).passed, false);
  assert.equal(run([["idempotency", "48|72"]]).passed, false);
  // Reject empty alternatives because text.includes("") would let every finding match the class.
  assert.equal(run([["idempotency", "48|"]]).passed, false);
  assert.equal(run([["idempotency", "48||72"]]).passed, false);
});

test("each oracle class requires its own finding", () => {
  const run = (findings: readonly ReviewFindingV5[]) =>
    evaluateReviewRun({
      oracle: {
        ...oracle,
        requiredObservations: [],
        requiredFindingTerms: [
          ["idempotency", "24"],
          ["retry-after", "backoff"],
        ],
      },
      findings,
      observations: [],
    });
  const both = {
    ...finding,
    title: "Retry outside the 24-hour idempotency window",
    body: "Retry-After is accepted without a backoff cap.",
  };
  assert.equal(run([both]).passed, false);
  assert.deepEqual(
    run([both]).failures.map(({ code }) => code),
    ["required_finding_missing"],
  );
  assert.equal(
    run([both, { ...finding, title: "Retry-After without backoff", body: "" }]).passed,
    true,
  );
});
