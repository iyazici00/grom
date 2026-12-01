import { isDeepStrictEqual } from "node:util";
import { digestJson, type JsonValue, type ReviewEngineRequest } from "./engines/contract.js";
import type { TrustedEvidenceObservation } from "./review-policy.js";
import type { ReviewV5 } from "./review-validation.js";

export interface ReviewDiscussionEntry {
  readonly locator: string;
  readonly actorId: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly body: string;
  readonly authoritySourceDigest?: string;
  readonly deleted?: true;
}

export interface ReviewReconsideration {
  readonly sourceReviewUrl: string;
  readonly review: ReviewV5;
  readonly newComments: readonly ReviewDiscussionEntry[];
}

export interface StoredReviewSnapshot {
  readonly review: ReviewV5;
  readonly observations: readonly TrustedEvidenceObservation[];
}

export function reviewDiscussionDigest(entries: readonly ReviewDiscussionEntry[]): string {
  return digestJson(entries as unknown as JsonValue);
}

export function changedReviewComments(
  current: readonly ReviewDiscussionEntry[],
  previous: readonly ReviewDiscussionEntry[],
): readonly ReviewDiscussionEntry[] {
  const known = new Map(previous.map((entry) => [entry.locator, entry]));
  const currentLocators = new Set(current.map(({ locator }) => locator));
  return [
    ...current.filter((entry) => !isDeepStrictEqual(entry, known.get(entry.locator))),
    ...previous
      .filter(({ locator }) => !currentLocators.has(locator))
      .map((entry) => ({ ...entry, deleted: true as const })),
  ];
}

export function assertReconsiderationIdentity(request: ReviewEngineRequest): void {
  const source = request.reconsideration?.review;
  if (source === undefined) return;
  if (
    source.schema_version !== "review.v5" ||
    source.installation_id !== request.installationId ||
    source.repository.id !== request.repository.id ||
    source.repository.owner !== request.repository.owner ||
    source.repository.name !== request.repository.name ||
    source.pull_request.number !== request.pullRequestNumber ||
    source.base_sha !== request.baseSha ||
    source.head_sha !== request.headSha ||
    source.merge_base_sha !== request.mergeBaseSha ||
    source.policy_hash !== request.policyHash ||
    source.configuration_hash !== request.configurationHash ||
    source.coverage.inventory_digest !== request.snapshot.reviewArtifacts.inventoryDigest ||
    source.coverage.status !== "complete" ||
    source.unverified_assumptions.length !== 0 ||
    source.conclusion === "INSUFFICIENT_EVIDENCE" ||
    source.run_id === request.runId ||
    request.reconsideration?.newComments.length === 0
  )
    throw new Error("review reconsideration source identity or completeness mismatch");
}
