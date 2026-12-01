import assert from "node:assert/strict";
import test from "node:test";
import {
  digestJson,
  engineAdapterProtocolVersion,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import {
  computeReviewVerdict,
  createReviewPolicy,
  digestReviewPolicy,
  type ResolvedReviewPolicy,
  type ReviewDecisionFacts,
  type TrustedEvidenceObservation,
  verifyReviewEvidence,
} from "./review-policy.js";
import type {
  ReviewEvidenceV5,
  ReviewFindingV5,
  ReviewV5,
  StructurallyValidatedReview,
  TrustedDiffIndex,
} from "./review-validation.js";
import { validateReviewOutput } from "./review-validation.js";
import {
  createTestReviewCase,
  testContextManifest,
  testEvidence,
  testFinding,
} from "./review-workflow.test-helper.js";

const digest = (character: string): string => `sha256:${character.repeat(64)}`;

function evidence(
  id: string,
  provenanceClass: ReviewEvidenceV5["provenance_class"] = "repository_observation",
): ReviewEvidenceV5 {
  return {
    provenance_class: provenanceClass,
    claim: `Claim for ${id}`,
    source: `source:${id}`,
    content_digest: digest(id === "evidence-1" ? "1" : "2"),
  };
}

function finding(
  _tag: string,
  embedded: readonly ReviewEvidenceV5[],
  actionability: ReviewFindingV5["actionability"] = "required",
): ReviewFindingV5 {
  return {
    severity: "high",
    actionability,
    category: "reliability",
    title: "Duplicate review on retry",
    body: "A retry creates a duplicate review after the process restarts, so the pull request receives duplicate reviews.",
    suggestion: "Reconcile before creating.",
    location: { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
    confidence: 0.98,
    ...(embedded.length === 0 ? {} : { evidence: embedded }),
  };
}

function validatedReview(
  options: {
    readonly evidence?: readonly ReviewEvidenceV5[];
    readonly findings?: readonly {
      readonly candidate: ReviewFindingV5;
      readonly status: "structurally_valid" | "rejected";
    }[];
    readonly coverage?: ReviewV5["coverage"]["status"];
    readonly assumptions?: number;
    readonly humanNeeds?: number;
    readonly policy?: ResolvedReviewPolicy;
    readonly conclusion?: ReviewV5["conclusion"];
  } = {},
): StructurallyValidatedReview {
  const resolvedPolicy = options.policy ?? policy();
  const coverage = options.coverage ?? "complete";
  const manifest = testContextManifest({
    runId: "run-review-42",
    headSha: "b".repeat(40),
    policyHash: resolvedPolicy.policyHash,
    configurationHash: digest("4"),
    inventoryDigest: digest("8"),
    fullDiffDigest: digest("7"),
  });
  const contextManifestDigest = digestJson(manifest);
  const review: ReviewV5 = {
    schema_version: "review.v5",
    installation_id: "10001",
    repository: { id: "20002", owner: "acme", name: "service" },
    pull_request: { number: 42 },
    run_id: "run-review-42",
    merge_base_sha: "c".repeat(40),
    base_sha: "a".repeat(40),
    head_sha: "b".repeat(40),
    policy_hash: resolvedPolicy.policyHash,
    configuration_hash: digest("4"),
    engine: {
      adapter: "fixture",
      adapter_version: "1.0.0",
      model: "deterministic-fixture",
      credential_mode: "none",
    },
    conclusion:
      options.conclusion ??
      (coverage !== "complete" || (options.assumptions ?? 0) > 0
        ? "INSUFFICIENT_EVIDENCE"
        : (options.findings ?? []).some(({ candidate }) => candidate.actionability === "required")
          ? "CHANGES_REQUIRED"
          : (options.findings ?? []).some(
                ({ candidate }) => candidate.actionability === "suggested",
              )
            ? "CHANGES_SUGGESTED"
            : (options.findings ?? []).length > 0
              ? "NO_BLOCKERS"
              : "CLEAN"),
    overview: {
      purpose: "Exercise deterministic review policy.",
      changes: ["Compute the review verdict."],
      files: [{ path: "src/publisher.ts", role: "Publishes the review." }],
    },
    summary: "Policy fixture",
    risk: "high",
    coverage: {
      status: coverage,
      context_manifest_digest: contextManifestDigest,
      inventory_digest: digest("8"),
      reviewed: {
        count: coverage === "complete" ? 1 : 0,
        digest: digestJson(coverage === "complete" ? ["src/publisher.ts"] : []),
      },
      omitted: {
        count: coverage === "complete" ? 0 : 1,
        digest: digestJson(coverage === "complete" ? [] : ["src/publisher.ts"]),
      },
    },
    checks: [
      {
        name: "claimed check",
        status: "passed",
        ...((options.evidence ?? []).length === 0 ? {} : { evidence: options.evidence }),
      },
    ],
    unverified_assumptions: Array.from({ length: options.assumptions ?? 0 }, (_, index) => ({
      claim: `Assumption ${String(index)}`,
      impact: "Material until verified",
    })),
    human_review_needs: Array.from({ length: options.humanNeeds ?? 0 }, (_, index) => ({
      area: `Area ${String(index)}`,
      reason: "Policy requires human judgment",
    })),
    findings: (options.findings ?? []).map(({ candidate, status }) =>
      status === "rejected"
        ? { ...candidate, location: { ...candidate.location, line: 1_000 } }
        : candidate,
    ),
  };
  const request: ReviewEngineRequest = {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-1",
    runId: review.run_id,
    attemptId: "attempt-1",
    attemptNumber: 1,
    idempotencyKey: "review:10001:20002:42:bbbb",
    installationId: review.installation_id,
    repository: review.repository,
    pullRequestNumber: review.pull_request.number,
    baseSha: review.base_sha,
    headSha: review.head_sha,
    mergeBaseSha: review.merge_base_sha,
    policyHash: review.policy_hash,
    configurationHash: review.configuration_hash,
    contextManifestDigest,
    contextManifest: manifest as ReviewEngineRequest["contextManifest"],
    prompt: { content: "Review exact head.", digest: digest("6") },
    snapshot: {
      kind: "read_only_checkout",
      path: "/workspace/read-only/run-review-42",
      reviewArtifacts: {
        path: "/controller/review.diff",
        digest: digest("7"),
        byteLength: 0,
        inventory: [{ path: "src/publisher.ts", status: "modified", additions: 1, deletions: 0 }],
        inventoryDigest: digest("8"),
        sections: [{ path: "src/publisher.ts", start: 0, end: 0 }],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "fixture",
      model: "deterministic-fixture",
      credentialMode: "none",
    },
    budgets: {
      deadlineAtMs: 1_000,
      maxOutputBytes: 100_000,
      maxWeightedTokens: 10_000,
      maxCostMicrounits: 1_000_000,
    },
  };
  const diff: TrustedDiffIndex = {
    changedFiles: ["src/publisher.ts"],
    materialFiles: coverage === "partial" ? [] : ["src/publisher.ts"],
    anchors: [{ path: "src/publisher.ts", side: "RIGHT", line: 42 }],
    snapshotFiles: [{ path: "src/publisher.ts", lineCount: 100 }],
    fullDiffDigest: digest("7"),
  };
  const outcome = validateReviewOutput({
    rawOutput: review,
    request,
    engine: {
      adapterId: "fixture",
      adapterVersion: "1.0.0",
      model: "deterministic-fixture",
      credentialMode: "none",
      quotaVisibility: "not_applicable",
    },
    diff,
    knownSecrets: [],
  });
  if (!outcome.ok) {
    throw new Error(`policy fixture validation failed: ${JSON.stringify(outcome)}`);
  }
  return outcome.value;
}

function observation(
  item: ReviewEvidenceV5,
  overrides: Partial<TrustedEvidenceObservation> = {},
): TrustedEvidenceObservation {
  return {
    runId: "run-review-42",
    headSha: "b".repeat(40),
    evidenceId: item.source,
    provenanceClass: item.provenance_class,
    source: item.source,
    contentDigest: item.content_digest,
    support: "supports",
    retrievedAtMs: 1,
    verifierId: "fixture-verifier",
    verifierVersion: "1.0.0",
    ...overrides,
  };
}

function policy(): ResolvedReviewPolicy {
  return createReviewPolicy(digest("4"));
}

function rehashPolicy(value: ResolvedReviewPolicy): ResolvedReviewPolicy {
  return { ...value, policyHash: digestReviewPolicy(value) };
}

test("inherited evidence requires explicit provenance and cannot cross code revisions", () => {
  const item = evidence("evidence-1");
  const review = validatedReview({ evidence: [item] });
  const prior = observation(item, { runId: "prior-review" });
  const input = {
    validatedReview: review,
    observations: [prior],
    policy: policy(),
    facts: facts(),
  };
  assert.equal(computeReviewVerdict(input).evidence[0]?.status, "rejected");
  assert.equal(
    computeReviewVerdict({ ...input, inheritedObservations: [prior] }).evidence[0]?.status,
    "verified",
  );
  assert.equal(
    computeReviewVerdict({
      ...input,
      observations: [observation(item), prior],
      inheritedObservations: [prior],
    }).evidence[0]?.status,
    "verified",
  );
  assert.equal(
    computeReviewVerdict({ ...input, observations: [prior, prior], inheritedObservations: [prior] })
      .identity,
    null,
  );
  const stale = { ...prior, headSha: "f".repeat(40) };
  assert.equal(
    computeReviewVerdict({ ...input, observations: [stale], inheritedObservations: [stale] })
      .evidence[0]?.status,
    "rejected",
  );
  assert.equal(
    computeReviewVerdict({
      ...input,
      inheritedObservations: [{ ...prior, contentDigest: digest("f") }],
    }).evidence[0]?.status,
    "rejected",
  );
});

function facts(overrides: Partial<ReviewDecisionFacts> = {}): ReviewDecisionFacts {
  return {
    runId: "run-review-42",
    headSha: "b".repeat(40),
    policyHash: policy().policyHash,
    configurationHash: digest("4"),
    runCondition: "complete",
    materialCoverageComplete: true,
    ...overrides,
  };
}

test("trusted observations exact-match provenance and produce deterministic evidence statuses", () => {
  const first = evidence("evidence-1");
  const second = evidence("evidence-2", "reproduced_test");
  const review = validatedReview({ evidence: [first, second] });
  const before = structuredClone(review);
  const one = verifyReviewEvidence({
    validatedReview: review,
    observations: [
      observation(second, { support: "unavailable", verifierId: "z" }),
      observation(first, { verifierId: "b" }),
      observation(first, { verifierId: "a", verifierVersion: "2.0.0" }),
    ],
  });
  const two = verifyReviewEvidence({
    validatedReview: review,
    observations: [
      observation(first, { verifierId: "a", verifierVersion: "2.0.0" }),
      observation(first, { verifierId: "b" }),
      observation(second, { support: "unavailable", verifierId: "z" }),
    ],
  });
  assert.deepEqual(one, two);
  assert.equal(one.ok, true);
  if (one.ok) {
    assert.deepEqual(
      one.value.assessments.map(({ status, reason, verifierIds }) => [status, reason, verifierIds]),
      [
        ["verified", "supported", ["a", "b"]],
        ["unverified", "unavailable", ["z"]],
      ],
    );
    assert.equal(Object.isFrozen(one.value), true);
  }
  assert.deepEqual(review, before);

  // Evidence stays unverified when a v5 observation has a different digest.
  const mismatch = verifyReviewEvidence({
    validatedReview: review,
    observations: [observation(first, { contentDigest: digest("9") })],
  });
  assert.equal(mismatch.ok, true);
  if (mismatch.ok) assert.equal(mismatch.value.assessments[0]?.status, "unverified");
});

test("evidence matches observations by digest and takes its class from the observation", () => {
  const decide = (item: ReviewEvidenceV5, seen: TrustedEvidenceObservation) =>
    computeReviewVerdict({
      validatedReview: validatedReview({
        findings: [{ candidate: finding("retold", [item]), status: "structurally_valid" }],
      }),
      observations: [seen],
      policy: policy(),
      facts: facts(),
    });
  const item = evidence("evidence-1");

  const retold = decide(item, observation(item, { source: "src/publisher.ts", evidenceId: "t" }));
  assert.equal(retold.evidence[0]?.status, "verified");
  assert.equal(retold.findings[0]?.status, "verified");

  const shell = decide(item, observation(item, { provenanceClass: "local_experiment" }));
  assert.equal(shell.evidence[0]?.status, "verified");
  assert.equal(shell.findings[0]?.status, "unverified");

  const inferred = evidence("evidence-1", "inference");
  const factual = decide(
    inferred,
    observation(inferred, { provenanceClass: "repository_observation" }),
  );
  assert.equal(factual.findings[0]?.status, "verified");
});

test("incomplete material coverage takes precedence over a required finding", () => {
  const item = evidence("evidence-1");
  const candidate = finding("candidate-1", [item]);
  const resolvedPolicy = policy();
  const review = validatedReview({
    evidence: [item],
    findings: [{ candidate, status: "structurally_valid" }],
    policy: resolvedPolicy,
  });
  const decision = computeReviewVerdict({
    validatedReview: review,
    observations: [observation(item)],
    policy: resolvedPolicy,
    facts: facts({
      policyHash: resolvedPolicy.policyHash,
      materialCoverageComplete: false,
    }),
  });
  assert.equal(decision.verdict, "INSUFFICIENT_EVIDENCE");
  assert.equal(decision.blockingFindingCount, 1);
  assert.deepEqual(decision.reasonCodes, ["required_finding", "material_coverage_incomplete"]);
});

test("model and controller completeness signals always fail closed", () => {
  const cases = [
    {
      review: validatedReview({ coverage: "partial" }),
      facts: facts(),
      reasons: ["material_coverage_incomplete"],
    },
    {
      review: validatedReview(),
      facts: facts({ runCondition: "budget_exhausted" }),
      reasons: ["run_degraded"],
    },
  ] as const;
  for (const item of cases) {
    const decision = computeReviewVerdict({
      validatedReview: item.review,
      observations: [],
      policy: policy(),
      facts: item.facts,
    });
    assert.equal(decision.verdict, "INSUFFICIENT_EVIDENCE");
    assert.deepEqual(decision.reasonCodes, item.reasons);
  }
});

test("complete reviews derive all four ready verdicts from strongest actionability", () => {
  const table: readonly [ReviewFindingV5["actionability"] | null, string][] = [
    [null, "CLEAN"],
    ["informational", "NO_BLOCKERS"],
    ["suggested", "CHANGES_SUGGESTED"],
    ["required", "CHANGES_REQUIRED"],
  ];
  for (const [actionability, verdict] of table) {
    const resolvedPolicy = policy();
    const review = validatedReview({
      findings:
        actionability === null
          ? []
          : [
              {
                candidate: finding(`candidate-${actionability}`, [], actionability),
                status: "structurally_valid",
              },
            ],
      policy: resolvedPolicy,
    });
    const decision = computeReviewVerdict({
      validatedReview: review,
      observations: [],
      policy: resolvedPolicy,
      facts: facts({ policyHash: resolvedPolicy.policyHash }),
    });
    assert.equal(decision.verdict, verdict);
  }
});

test("model conclusion cannot contradict published finding actionability", () => {
  assert.throws(
    () =>
      validatedReview({
        conclusion: "NO_BLOCKERS",
        findings: [
          {
            candidate: finding("candidate-required", [], "required"),
            status: "structurally_valid",
          },
        ],
      }),
    /conclusion_mismatch/,
  );
});

test("evidence status does not downgrade a model-owned required actionability", () => {
  const inferred = evidence("evidence-1", "inference");
  const independent = evidence("evidence-2", "independent_engine");
  const candidate = finding("candidate-1", [inferred, independent]);
  const resolvedPolicy = policy();
  const rule = resolvedPolicy.rules.find(
    ({ category, severity }) => category === "reliability" && severity === "high",
  );
  assert.ok(rule);
  const rules = resolvedPolicy.rules.map((item) =>
    item === rule
      ? {
          ...item,
          evidenceAnyOf: ["repository_observation", "inference", "independent_engine"] as const,
        }
      : item,
  );
  const inferencePolicy = rehashPolicy({ ...resolvedPolicy, rules });
  const review = validatedReview({
    evidence: [inferred, independent],
    findings: [{ candidate, status: "structurally_valid" }],
    policy: inferencePolicy,
  });
  const decision = computeReviewVerdict({
    validatedReview: review,
    observations: [observation(inferred), observation(independent)],
    policy: inferencePolicy,
    facts: facts({ policyHash: inferencePolicy.policyHash }),
  });
  assert.equal(decision.verdict, "CHANGES_REQUIRED");
  assert.equal(decision.findings[0]?.status, "unverified");
  assert.equal(decision.blockingFindingCount, 1);
  assert.deepEqual(decision.reasonCodes, ["required_finding"]);

  const rejected = validatedReview({
    findings: [{ candidate: finding("bad", []), status: "rejected" }],
    assumptions: 1,
  });
  const rejectedDecision = computeReviewVerdict({
    validatedReview: rejected,
    observations: [],
    policy: policy(),
    facts: facts(),
  });
  assert.equal(rejectedDecision.verdict, "INSUFFICIENT_EVIDENCE");
  assert.deepEqual(rejectedDecision.reasonCodes, ["rejected_candidate", "unverified_assumption"]);
});

test("model check and human-review claims stay advisory while assumptions fail closed", () => {
  const review = validatedReview({ humanNeeds: 1, assumptions: 1 });
  const decision = computeReviewVerdict({
    validatedReview: review,
    observations: [],
    policy: policy(),
    facts: facts(),
  });
  assert.equal(review.review.checks[0]?.status, "passed");
  assert.equal(decision.verdict, "INSUFFICIENT_EVIDENCE");
  assert.deepEqual(decision.reasonCodes, ["unverified_assumption"]);
});

test("a fact outside the code does not make the result incomplete", () => {
  const decision = computeReviewVerdict({
    validatedReview: validatedReview({ humanNeeds: 2 }),
    observations: [],
    policy: policy(),
    facts: facts(),
  });
  assert.equal(decision.verdict, "CLEAN");
  assert.deepEqual(decision.reasonCodes, ["clean"]);
});

test("invalid or ambiguous policy fails closed without trusting model check claims", () => {
  const clean = validatedReview();
  const invalidPolicy = policy();
  const decision = computeReviewVerdict({
    validatedReview: clean,
    observations: [],
    policy: { ...invalidPolicy, rules: invalidPolicy.rules.slice(1) },
    facts: facts(),
  });
  assert.equal(decision.verdict, "INSUFFICIENT_EVIDENCE");
  assert.deepEqual(decision.reasonCodes, ["policy_invalid"]);

  const incomplete = validatedReview({ coverage: "partial" });
  const incompleteDecision = computeReviewVerdict({
    validatedReview: incomplete,
    observations: [],
    policy: policy(),
    facts: facts({ materialCoverageComplete: false }),
  });
  assert.equal(incompleteDecision.verdict, "INSUFFICIENT_EVIDENCE");
});

test("evidence verification fails closed on malformed input and exact-matches exit status", () => {
  const item = { ...evidence("evidence-1"), exit_status: 0 };
  const review = validatedReview({ evidence: [item] });
  const mismatch = verifyReviewEvidence({
    validatedReview: review,
    observations: [observation(item, { exitStatus: 1 })],
  });
  assert.equal(mismatch.ok, true);
  if (mismatch.ok) {
    assert.equal(mismatch.value.assessments[0]?.status, "unverified");
    assert.equal(mismatch.value.assessments[0]?.reason, "missing_observation");
  }

  for (const malformed of [
    {
      validatedReview: {
        ...review,
        review: {
          ...review.review,
          checks: [{ name: "claimed check", status: "passed", evidence: [null] }],
        },
      },
      observations: [],
    },
    { validatedReview: review, observations: [null] },
  ]) {
    assert.deepEqual(verifyReviewEvidence(malformed as never), {
      ok: false,
      issues: [{ code: "verification_input_invalid" }],
    });
  }
});

test("decision rejects stale identities, malformed facts, and altered validation annotations", () => {
  const item = evidence("evidence-1");
  const candidate = finding("candidate-1", [item]);
  const review = validatedReview({
    evidence: [item],
    findings: [{ candidate, status: "structurally_valid" }],
  });
  const valid = {
    validatedReview: review,
    observations: [observation(item)],
    policy: policy(),
    facts: facts(),
  };

  const invalidInputs = [
    { ...valid, policy: { ...policy(), policyHash: digest("9") } },
    {
      ...valid,
      policy: {
        ...policy(),
        rules: policy().rules.map((rule, index) =>
          index === 0
            ? {
                ...rule,
                disposition: "blocking" as const,
                onUnverified: "insufficient_evidence" as const,
              }
            : rule,
        ),
      },
    },
    { ...valid, facts: facts({ runId: "another-run" }) },
    {
      ...valid,
      validatedReview: { ...review, findings: [] },
    },
    {
      ...valid,
      validatedReview: {
        ...review,
        review: { ...review.review, coverage: { ...review.review.coverage, status: "bogus" } },
      },
    },
    {
      ...valid,
      policy: { ...policy(), rules: [null, ...policy().rules.slice(1)] },
    },
  ];
  for (const input of invalidInputs) {
    const decision = computeReviewVerdict(input as never);
    assert.equal(decision.verdict, "INSUFFICIENT_EVIDENCE");
    assert.deepEqual(decision.reasonCodes, ["policy_invalid"]);
  }
});

test("public policy seams capture stateful wrapper properties exactly once", () => {
  const item = evidence("evidence-1");
  const candidate = finding("candidate-1", [item]);
  const review = validatedReview({
    evidence: [item],
    findings: [{ candidate, status: "structurally_valid" }],
  });
  const forged = { ...review, findings: [] };
  let verificationReads = 0;
  const verificationInput = { observations: [observation(item)] };
  Object.defineProperty(verificationInput, "validatedReview", {
    enumerable: true,
    get() {
      verificationReads += 1;
      return verificationReads === 1 ? review : forged;
    },
  });
  const verification = verifyReviewEvidence(verificationInput as never);
  assert.equal(verification.ok, true);
  assert.equal(verificationReads, 1);

  let decisionReads = 0;
  const decisionInput = {
    observations: [observation(item)],
    policy: policy(),
    facts: facts(),
  };
  Object.defineProperty(decisionInput, "validatedReview", {
    enumerable: true,
    get() {
      decisionReads += 1;
      return decisionReads === 1 ? review : forged;
    },
  });
  const decision = computeReviewVerdict(decisionInput as never);
  assert.equal(decision.verdict, "CHANGES_REQUIRED");
  assert.equal(decisionReads, 1);
});

test("severity does not change merge readiness at any value", () => {
  const item = testEvidence("evidence-policy");
  for (const severity of ["low", "medium", "high", "critical"] as const) {
    const reviewCase = createTestReviewCase({
      runId: `run-policy-${severity}`,
      evidence: [item],
      observedEvidenceIds: [],
      findings: [
        {
          ...testFinding(
            "policy",
            { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
            [item],
          ),
          category: "policy",
          severity,
          actionability: "suggested",
        },
      ],
    });
    assert.equal(
      reviewCase.decision.findings[0]?.rule?.disposition,
      "advisory",
      `severity ${severity} must not make a suggested finding required`,
    );
    assert.equal(reviewCase.decision.blockingFindingCount, 0);
    assert.equal(reviewCase.decision.verdict, "CHANGES_SUGGESTED");
  }
});

test("external maintainer obligations do not become a code-review verdict", () => {
  const unmet = createTestReviewCase({
    runId: "run-obligation-unmet",
    obligationIds: ["obligation-10"],
    checks: [{ obligation_id: "obligation-10", name: "maintainer note", status: "failed" }],
  });
  assert.equal(unmet.decision.verdict, "CLEAN");
  assert.equal(unmet.decision.reasonCodes.includes("maintainer_obligation_unmet"), false);

  const satisfied = createTestReviewCase({
    runId: "run-obligation-satisfied",
    obligationIds: ["obligation-10"],
    checks: [{ obligation_id: "obligation-10", name: "maintainer note", status: "passed" }],
  });
  assert.equal(satisfied.decision.verdict, "CLEAN");
});

test("undemonstrated external obligations remain outside Review semantics", () => {
  for (const checks of [
    [],
    [{ obligation_id: "obligation-10", name: "n", status: "unavailable" as const }],
    [{ obligation_id: "obligation-other", name: "n", status: "passed" as const }],
  ]) {
    const reviewCase = createTestReviewCase({
      runId: `run-obligation-${String(checks.length)}-${checks[0]?.obligation_id ?? "none"}`,
      obligationIds: ["obligation-10"],
      checks,
    });
    assert.equal(reviewCase.decision.verdict, "CLEAN");
    assert.equal(
      reviewCase.decision.reasonCodes.includes("maintainer_obligation_unverified"),
      false,
    );
  }
});
