import type { ReviewEvidenceV5, ReviewFindingV5 } from "./review-validation.js";

interface ReviewEvalObservation {
  readonly source: string;
  readonly contentDigest: string;
  readonly provenanceClass: ReviewEvidenceV5["provenance_class"];
  readonly support: "supports" | "contradicts" | "indeterminate" | "unavailable";
}

export interface ReviewEvalOracle {
  readonly id: string;
  readonly requiredObservations: readonly {
    readonly source: string;
    readonly provenanceClass?: ReviewEvidenceV5["provenance_class"];
  }[];
  readonly requiredFindingTerms: readonly (readonly string[])[];
  readonly forbiddenFindingTerms?: readonly (readonly string[])[];
  readonly maximumFindings?: number;
}

interface ReviewEvalResult {
  readonly passed: boolean;
  readonly failures: readonly {
    readonly code:
      | "required_observation_missing"
      | "required_finding_missing"
      | "forbidden_finding_present"
      | "finding_limit_exceeded"
      | "finding_evidence_unobserved"
      | "analysis_incomplete";
    readonly detail: string;
  }[];
}

function findingText(finding: ReviewFindingV5): string {
  return [
    finding.title,
    finding.body,
    finding.suggestion ?? "",
    finding.location.type === "diff" || finding.location.type === "file"
      ? finding.location.path
      : "",
  ]
    .join("\n")
    .toLocaleLowerCase("en-US");
}

// The oracle names the defect mechanism, not the model's wording: `a|b` inside a term are accepted
// spellings of the same mechanism, and terms are still combined with AND. An empty alternative
// (`a|`) is dropped rather than matching everything: otherwise a single typo would silently credit the class.
function matchesTerms(text: string, terms: readonly string[]): boolean {
  return terms.every((term) =>
    term
      .toLocaleLowerCase("en-US")
      .split("|")
      .filter((alternative) => alternative.length > 0)
      .some((alternative) => text.includes(alternative)),
  );
}

// A class is exhausted when it has its own finding: text matching the terms of several classes
// closes exactly one of them. Without this, a single paragraph mentioning another class's identifier
// in passing was counted as a separate found class.
function matchedClasses(
  findingTexts: readonly string[],
  classes: readonly (readonly string[])[],
): ReadonlySet<number> {
  const owner = new Map<number, number>();
  const assign = (classIndex: number, visited: Set<number>): boolean => {
    const terms = classes[classIndex];
    if (terms === undefined) return false;
    for (const [findingIndex, text] of findingTexts.entries()) {
      if (visited.has(findingIndex) || !matchesTerms(text, terms)) continue;
      visited.add(findingIndex);
      const held = owner.get(findingIndex);
      if (held === undefined || assign(held, visited)) {
        owner.set(findingIndex, classIndex);
        return true;
      }
    }
    return false;
  };
  const matched = new Set<number>();
  for (const [classIndex] of classes.entries()) {
    if (assign(classIndex, new Set())) matched.add(classIndex);
  }
  return matched;
}

export function evaluateReviewRun(input: {
  readonly oracle: ReviewEvalOracle;
  readonly findings: readonly ReviewFindingV5[];
  readonly observations: readonly ReviewEvalObservation[];
  readonly initialSources?: readonly { readonly source: string; readonly contentDigest: string }[];
  readonly repositoryFiles?: readonly string[];
  readonly analysisCondition?: "complete" | "budget_exhausted";
}): ReviewEvalResult {
  const failures: ReviewEvalResult["failures"][number][] = [];
  if (input.analysisCondition !== undefined && input.analysisCondition !== "complete") {
    failures.push({
      code: "analysis_incomplete",
      detail: `${input.oracle.id}:${input.analysisCondition}`,
    });
  }
  const observations = [...input.observations];
  for (const required of input.oracle.requiredObservations) {
    if (
      !observations.some(
        (observation) =>
          observation.source === required.source &&
          observation.support === "supports" &&
          (required.provenanceClass === undefined ||
            observation.provenanceClass === required.provenanceClass),
      )
    ) {
      failures.push({
        code: "required_observation_missing",
        detail: `${input.oracle.id}:${required.source}`,
      });
    }
  }

  const findingTexts = input.findings.map(findingText);
  const matched = matchedClasses(findingTexts, input.oracle.requiredFindingTerms);
  for (const [index, terms] of input.oracle.requiredFindingTerms.entries()) {
    if (!matched.has(index)) {
      failures.push({
        code: "required_finding_missing",
        detail: `${input.oracle.id}:${terms.join("+")}`,
      });
    }
  }
  for (const terms of input.oracle.forbiddenFindingTerms ?? []) {
    if (findingTexts.some((text) => matchesTerms(text, terms))) {
      failures.push({
        code: "forbidden_finding_present",
        detail: `${input.oracle.id}:${terms.join("+")}`,
      });
    }
  }

  if (
    input.oracle.maximumFindings !== undefined &&
    input.findings.length > input.oracle.maximumFindings
  ) {
    failures.push({
      code: "finding_limit_exceeded",
      detail: `${input.oracle.id}:${String(input.findings.length)}>${String(input.oracle.maximumFindings)}`,
    });
  }

  const repositoryFiles = new Set(input.repositoryFiles ?? []);
  const observedSources = new Set(
    [
      ...(input.initialSources ?? []),
      ...observations
        .filter(({ support }) => support === "supports")
        .map(({ source, contentDigest }) => ({ source, contentDigest })),
    ].map(({ source, contentDigest }) => `${source}\u0000${contentDigest}`),
  );
  for (const [index, finding] of input.findings.entries()) {
    for (const evidence of finding.evidence ?? []) {
      if (
        repositoryFiles.has(evidence.source) &&
        !observedSources.has(`${evidence.source}\u0000${evidence.content_digest}`)
      ) {
        failures.push({
          code: "finding_evidence_unobserved",
          detail: `${input.oracle.id}:finding[${String(index + 1)}]:${evidence.source}`,
        });
      }
    }
  }

  return Object.freeze({ passed: failures.length === 0, failures: Object.freeze(failures) });
}
