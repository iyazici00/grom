import assert from "node:assert/strict";
import test from "node:test";
import {
  assessPolicyCitations,
  buildInstructionCitationIndex,
  normalizeInstructionText,
  policyCitationEvidence,
} from "./policy-citation.js";
import type { ReviewEvidenceV5, ReviewFindingV5 } from "./review-validation.js";

const instructionContent =
  "# Contract\r\n\r\nNever edit a green committed test so that your\r\n  change becomes green.\r\n";
const instructionDigest = `sha256:${"9".repeat(64)}`;
const quote = "Never edit a green committed test so that your change becomes green.";

const index = buildInstructionCitationIndex([
  { path: "AGENTS.md", contentDigest: instructionDigest, content: instructionContent },
]);

function evidence(overrides: Partial<ReviewEvidenceV5> = {}): ReviewEvidenceV5 {
  return {
    provenance_class: "repository_observation",
    claim: quote,
    source: "AGENTS.md",
    content_digest: instructionDigest,
    ...overrides,
  };
}

function candidate(overrides: Partial<ReviewFindingV5> = {}): ReviewFindingV5 {
  return {
    severity: "high",
    actionability: "required",
    category: "policy",
    title: "Committed test rewritten",
    body: "A previously green committed test was rewritten together with the implementation, so it can no longer fail on the old contract and the regression signal is lost.",
    suggestion: "Keep the green test and add a new one.",
    location: { type: "diff", path: "src/handler.spec.ts", side: "RIGHT", line: 12 },
    confidence: 0.9,
    evidence: [evidence()],
    ...overrides,
  };
}

function assess(finding: ReviewFindingV5, items?: readonly ReviewEvidenceV5[]) {
  const assessed = items === undefined ? finding : { ...finding, evidence: items };
  const [first] = assessPolicyCitations({ findings: [assessed], index });
  if (first === undefined) throw new Error("assessment is missing");
  const { finding: _finding, ...rest } = first;
  return rest;
}

test("a policy candidate quoting a cited instruction verbatim is admissible", () => {
  assert.deepEqual(assess(candidate()), { admissible: true, code: null });
});

test("instruction quotes match across CRLF and wrapped-line whitespace", () => {
  assert.equal(
    normalizeInstructionText("Never edit a green\r\n  committed   test."),
    "never edit a green committed test.",
  );
});

test("a policy candidate whose citation digest matches no base_instruction source is inadmissible", () => {
  assert.deepEqual(
    assess(candidate(), [evidence({ content_digest: `sha256:${"8".repeat(64)}` })]),
    { admissible: false, code: "policy_citation_digest_unknown" },
  );
});

test("a policy candidate quoting a sentence absent from the cited instruction is inadmissible", () => {
  assert.deepEqual(
    assess(candidate(), [evidence({ claim: "Never rewrite a test unless the contract changed." })]),
    { admissible: false, code: "policy_citation_not_verbatim" },
  );
});

test("a policy candidate carrying no embedded evidence is inadmissible", () => {
  assert.deepEqual(assess(candidate(), []), {
    admissible: false,
    code: "policy_citation_missing",
  });
});

test("a citation shorter than the minimum quote length is inadmissible", () => {
  assert.deepEqual(assess(candidate(), [evidence({ claim: "Never edit" })]), {
    admissible: false,
    code: "policy_citation_too_short",
  });
});

test("a verbatim citation wrapped in one pair of framing quotes is admissible", () => {
  for (const [open, close] of [
    ["«", "»"],
    ["“", "”"],
    ["„", "“"],
    ['"', '"'],
    ["'", "'"],
  ]) {
    assert.deepEqual(
      assess(candidate(), [evidence({ claim: `${open}${quote}${close}` })]),
      { admissible: true, code: null },
      `${open}…${close}`,
    );
  }
});

test("a quote on one side only or a mismatched pair still breaks the verbatim match", () => {
  for (const claim of [`«${quote}`, `${quote}»`, `«${quote}”`]) {
    assert.deepEqual(
      assess(candidate(), [evidence({ claim })]),
      { admissible: false, code: "policy_citation_not_verbatim" },
      claim,
    );
  }
});

test("the minimum quote length is measured without the framing quotes", () => {
  assert.deepEqual(assess(candidate(), [evidence({ claim: "«Never edit a green comm»" })]), {
    admissible: false,
    code: "policy_citation_too_short",
  });
});

test("quotes that belong to the instruction text keep matching verbatim", () => {
  const quoted = buildInstructionCitationIndex([
    {
      path: "AGENTS.md",
      contentDigest: instructionDigest,
      content: 'Reviewers write "never edit a green committed test" on every such change.\n',
    },
  ]);
  for (const claim of [
    '"never edit a green committed test"',
    '"Reviewers write "never edit a green committed test" on every such change."',
  ]) {
    assert.equal(
      assessPolicyCitations({
        findings: [candidate({ evidence: [evidence({ claim })] })],
        index: quoted,
      })[0]?.admissible,
      true,
      claim,
    );
  }
});

test("a wrapped multi-line rule with code spans matches once its framing quotes are removed", () => {
  const rule = buildInstructionCitationIndex([
    {
      path: "docs/agents/review.md",
      contentDigest: instructionDigest,
      content:
        "- Behavior change on the money path (`modules/ledger`, `modules/fees`) without a new\n  cell in `test/money-matrix/cells/` — P0, even with a new unit spec.\n",
    },
  ]);
  const claim =
    "«Behavior change on the money path (`modules/ledger`, `modules/fees`) without a new cell in `test/money-matrix/cells/` — P0, even with a new unit spec.»";
  assert.deepEqual(
    assessPolicyCitations({
      findings: [candidate({ evidence: [evidence({ claim, source: "docs/agents/review.md" })] })],
      index: rule,
    }).map(({ admissible, code }) => ({ admissible, code })),
    [{ admissible: true, code: null }],
  );
});

test("a citation naming a different instruction path is inadmissible", () => {
  assert.deepEqual(assess(candidate(), [evidence({ source: "CONTRIBUTING.md" })]), {
    admissible: false,
    code: "policy_citation_path_mismatch",
  });
});

test("the instruction locator is accepted in place of the bare path", () => {
  assert.equal(
    assess(candidate(), [evidence({ source: `AGENTS.md@${"a".repeat(40)}` })])?.admissible,
    true,
  );
});

test("non-policy candidates are never assessed for instruction citation", () => {
  assert.deepEqual(assess(candidate({ category: "correctness", evidence: [] })), {
    admissible: true,
    code: null,
  });
});

test("two instructions with identical content keep both paths citable", () => {
  const shared = buildInstructionCitationIndex([
    { path: "AGENTS.md", contentDigest: instructionDigest, content: instructionContent },
    { path: "apps/core/AGENTS.md", contentDigest: instructionDigest, content: instructionContent },
  ]);
  for (const path of ["AGENTS.md", "apps/core/AGENTS.md"]) {
    assert.equal(
      assessPolicyCitations({
        findings: [candidate({ evidence: [evidence({ source: path })] })],
        index: shared,
      })[0]?.admissible,
      true,
      `${path} must stay citable when another instruction has identical content`,
    );
  }
});

test("an instruction path containing an at sign stays citable", () => {
  const scoped = buildInstructionCitationIndex([
    { path: "apps/@core/AGENTS.md", contentDigest: instructionDigest, content: instructionContent },
  ]);
  assert.equal(
    assessPolicyCitations({
      findings: [
        candidate({ evidence: [evidence({ source: `apps/@core/AGENTS.md@${"b".repeat(40)}` })] }),
      ],
      index: scoped,
    })[0]?.admissible,
    true,
  );
});

test("a code-observation evidence item with an unknown digest and a non-instruction source does not override a real citation attempt, regardless of order", () => {
  const notVerbatim = evidence({ claim: "Never rewrite a test unless the contract changed." });
  const codeObservation = evidence({
    claim: "The publisher writes the outbox row before the remote call.",
    source: "src/publisher.ts",
    content_digest: `sha256:${"7".repeat(64)}`,
  });
  assert.deepEqual(assess(candidate(), [notVerbatim, codeObservation]), {
    admissible: false,
    code: "policy_citation_not_verbatim",
  });
  assert.deepEqual(assess(candidate(), [codeObservation, notVerbatim]), {
    admissible: false,
    code: "policy_citation_not_verbatim",
  });
});

test("evidence excluded from candidacy on both sides still yields policy_citation_missing", () => {
  const codeObservationA = evidence({
    source: "src/publisher.ts",
    content_digest: `sha256:${"7".repeat(64)}`,
  });
  const codeObservationB = evidence({
    source: "src/handler.ts",
    content_digest: `sha256:${"6".repeat(64)}`,
  });
  assert.deepEqual(assess(candidate(), [codeObservationA, codeObservationB]), {
    admissible: false,
    code: "policy_citation_missing",
  });
});

test("a line or anchor suffix is treated as a known path only for code classification, not for admission", () => {
  // Digest unknown, source with a line suffix that resolves to a known instruction path once
  // stripped: classified as digest_unknown rather than excluded as missing.
  assert.deepEqual(
    assess(candidate(), [
      evidence({ source: "AGENTS.md:136", content_digest: `sha256:${"8".repeat(64)}` }),
    ]),
    { admissible: false, code: "policy_citation_digest_unknown" },
  );
  // Digest known, but admission still compares the literal source: the line suffix is not
  // stripped for the path match itself, so this stays a path mismatch rather than a success.
  assert.deepEqual(assess(candidate(), [evidence({ source: "AGENTS.md:136" })]), {
    admissible: false,
    code: "policy_citation_path_mismatch",
  });
});

test("rank order keeps the closest-to-success code independent of array order across all tiers", () => {
  const tooShort = evidence({ claim: "Never edit" });
  const pathMismatch = evidence({ source: "CONTRIBUTING.md" });
  const digestUnknown = evidence({ content_digest: `sha256:${"8".repeat(64)}` });
  const excluded = evidence({
    source: "src/publisher.ts",
    content_digest: `sha256:${"7".repeat(64)}`,
  });
  const orderings = [
    [tooShort, pathMismatch, digestUnknown, excluded],
    [excluded, digestUnknown, pathMismatch, tooShort],
    [pathMismatch, excluded, tooShort, digestUnknown],
  ];
  for (const evidenceList of orderings) {
    assert.deepEqual(assess(candidate(), evidenceList), {
      admissible: false,
      code: "policy_citation_too_short",
    });
  }
});

test("policyCitationEvidence reports source, digest, claim, and the digest/path facts per item", () => {
  const records = policyCitationEvidence(
    candidate({
      evidence: [
        evidence(),
        evidence({ source: "CONTRIBUTING.md" }),
        evidence({ content_digest: `sha256:${"8".repeat(64)}` }),
      ],
    }),
    index,
  );
  assert.deepEqual(records, [
    {
      source: "AGENTS.md",
      contentDigest: instructionDigest,
      claim: quote,
      digestKnown: true,
      pathMatched: true,
    },
    {
      source: "CONTRIBUTING.md",
      contentDigest: instructionDigest,
      claim: quote,
      digestKnown: true,
      pathMatched: false,
    },
    {
      source: "AGENTS.md",
      contentDigest: `sha256:${"8".repeat(64)}`,
      claim: quote,
      digestKnown: false,
      pathMatched: false,
    },
  ]);
});
