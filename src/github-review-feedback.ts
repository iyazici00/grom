import { parseReducedFindingLocation, type ReducedFindingLocation } from "./finding-fingerprint.js";
import type { GitHubRestApi } from "./github-publication.js";
import type { ReviewFindingV5 } from "./review-validation.js";
import type { CoordinatorRepository } from "./storage/repository.js";

type FeedbackDisposition = "negative" | "conflicting" | "useful" | "unclear";
const reactionPageSize = 100;

export interface ReviewFeedbackSummary {
  readonly entries: readonly {
    readonly normalizedFingerprint: string;
    readonly disposition: FeedbackDisposition;
    readonly useful: number;
    readonly negative: number;
    readonly unclear: number;
    readonly category: ReviewFindingV5["category"];
    readonly location: ReducedFindingLocation | null;
    readonly claim: string;
  }[];
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("invalid GitHub review feedback response");
  }
  return value as Record<string, unknown>;
}

function login(value: unknown): string {
  const result = object(value).login;
  if (typeof result !== "string" || result.length < 1 || result.length > 100) {
    throw new Error("invalid GitHub review feedback actor");
  }
  return result;
}

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

async function canWrite(
  api: GitHubRestApi,
  root: string,
  actor: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const cached = cache.get(actor);
  if (cached !== undefined) return cached;
  const permission = object(
    await api.request("GET", `${root}/collaborators/${pathSegment(actor)}/permission`),
  ).permission;
  const allowed = permission === "write" || permission === "maintain" || permission === "admin";
  cache.set(actor, allowed);
  return allowed;
}

export async function refreshReviewFeedback(input: {
  readonly api: GitHubRestApi;
  readonly repository: CoordinatorRepository;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly repositoryOwner: string;
  readonly repositoryName: string;
  readonly subjectNumber: number;
  readonly excludeRunId?: string;
}): Promise<ReviewFeedbackSummary> {
  const targets = input.repository
    .listReviewFeedbackTargets({
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      subjectNumber: input.subjectNumber,
    })
    .filter(({ runId }) => input.excludeRunId === undefined || runId !== input.excludeRunId);
  const root = `/repos/${pathSegment(input.repositoryOwner)}/${pathSegment(input.repositoryName)}`;
  const permissionCache = new Map<string, boolean>();
  const entries: ReviewFeedbackSummary["entries"][number][] = [];
  for (const target of targets) {
    const reactions: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const response = await input.api.request(
        "GET",
        `${root}/pulls/comments/${pathSegment(target.remoteCommentId)}/reactions?per_page=${String(reactionPageSize)}&page=${String(page)}`,
      );
      if (!Array.isArray(response)) throw new Error("invalid GitHub review feedback response");
      reactions.push(...response);
      if (response.length < reactionPageSize) {
        break;
      }
    }
    let useful = 0;
    let negative = 0;
    let unclear = 0;
    for (const value of reactions) {
      const reaction = object(value);
      const content = reaction.content;
      if (content !== "+1" && content !== "-1" && content !== "confused") continue;
      // A reaction from a deleted account cannot be authorized, but must not permanently break this PR's review.
      if (reaction.user === null || reaction.user === undefined) continue;
      if (!(await canWrite(input.api, root, login(reaction.user), permissionCache))) continue;
      if (content === "+1") useful += 1;
      else if (content === "-1") negative += 1;
      else unclear += 1;
    }
    const classifiedCategories = [useful, negative, unclear].filter((count) => count > 0).length;
    const disposition: FeedbackDisposition =
      classifiedCategories > 1
        ? "conflicting"
        : negative > 0
          ? "negative"
          : useful > 0
            ? "useful"
            : "unclear";
    const entry = {
      normalizedFingerprint: target.normalizedFingerprint,
      disposition,
      useful,
      negative,
      unclear,
      category: target.category,
      location: parseReducedFindingLocation(target.locationJson),
      claim: target.claim,
    } as const;
    entries.push(entry);
  }
  return {
    entries,
  };
}
