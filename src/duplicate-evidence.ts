export interface DuplicateEvidence {
  readonly issue_number: number;
  readonly match: "exact_title" | "normalized_title";
}

export function isDuplicateEvidenceList(value: unknown): value is readonly DuplicateEvidence[] {
  if (!Array.isArray(value) || value.length > 20) return false;
  const issueNumbers = new Set<number>();
  for (const item of value) {
    if (item === null || Array.isArray(item) || typeof item !== "object") return false;
    const record = item as Record<string, unknown>;
    if (
      Object.keys(record).sort().join(",") !== "issue_number,match" ||
      !Number.isSafeInteger(record.issue_number) ||
      (record.issue_number as number) <= 0 ||
      (record.match !== "exact_title" && record.match !== "normalized_title") ||
      issueNumbers.has(record.issue_number as number)
    ) {
      return false;
    }
    issueNumbers.add(record.issue_number as number);
  }
  return true;
}

function normalizeIssueTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function boundedDuplicateCandidates(
  title: string,
  candidates: readonly { readonly number: number; readonly title: string }[],
  limit = 20,
): readonly DuplicateEvidence[] {
  const normalized = normalizeIssueTitle(title);
  const evidence: DuplicateEvidence[] = [];
  for (const candidate of candidates.slice(0, limit)) {
    if (candidate.title === title) {
      evidence.push({ issue_number: candidate.number, match: "exact_title" });
    } else if (normalizeIssueTitle(candidate.title) === normalized) {
      evidence.push({ issue_number: candidate.number, match: "normalized_title" });
    }
  }
  return evidence;
}
