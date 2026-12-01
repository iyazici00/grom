import { digestJson } from "./engines/contract.js";
import { GitHubRestError } from "./github-publication.js";
import type { GitHubTriageApi } from "./github-triage-context.js";
import { observeGitHubIssue } from "./github-triage-context.js";
import type { IssueAnalysisCommentPlan } from "./issue-analysis.js";
import type {
  ClaimedPublicationOutbox,
  PublicationAuthorityObservation,
  RejectPublicationOutbox,
} from "./storage/repository.js";
import {
  assertPublicationMutationAllowed,
  PublicationTransportError,
  type GitHubPublicationTransport,
  PublicationLeaseExpiredError,
  observationFailure,
} from "./publication.js";

class IssueCommentPublicationError extends Error {
  readonly retryable: boolean;
  constructor(code: string, retryable = false) {
    super(code);
    this.name = "IssueCommentPublicationError";
    this.retryable = retryable;
  }
}

// 429 is excluded on purpose: GitHub requires honoring retry-after, which this transport does not read,
// and a retry would aggravate the installation-wide secondary limit. A raw GitHubRestError comes from
// observation: it calls GitHub outside this transport and is the first to fail in the target incident.
export function isRetryableDeliveryFailure(error: unknown): boolean {
  if (error instanceof GitHubRestError) return error.retryable && error.status !== 429;
  return (
    error instanceof IssueCommentPublicationError &&
    error.retryable &&
    error.message !== "github_http_429"
  );
}

// As in TrustedPublicationWorker: an observation failure consumes the authority budget, not the attempt,
// and is terminal only on 404/410/422; a fresh token or a rate-limit pause fixes publication 401/403.
export function classifyIssueCommentFailure(
  phase: "observe" | "publish",
  error: unknown,
): { readonly code: string; readonly retryable: boolean; readonly authority: boolean } {
  if (phase === "observe") {
    const failure = observationFailure(error);
    if (failure.terminal && failure.cause !== null) {
      return { code: failure.cause, retryable: false, authority: false };
    }
    const code =
      failure.cause === null ? "authority_unavailable" : `authority_unavailable:${failure.cause}`;
    return { code, retryable: true, authority: true };
  }
  const code =
    error instanceof GitHubRestError
      ? `github_http_${String(error.status)}`
      : error instanceof IssueCommentPublicationError
        ? error.message
        : null;
  if (code === null) return { code: "transport_failed", retryable: true, authority: false };
  const retryable =
    isRetryableDeliveryFailure(error) || code === "github_http_401" || code === "github_http_403";
  return { code, retryable, authority: false };
}

// Mirrors #assertPublicationObservation: the issue_comment base is provenance, not authority.
export function issueCommentStaleReason(
  claim: ClaimedPublicationOutbox,
  observation: PublicationAuthorityObservation,
): RejectPublicationOutbox["reasonCode"] | null {
  if (!observation.targetEligible) return "target_ineligible";
  if (
    claim.targetRevisionDigest !== null &&
    observation.targetRevisionDigest !== claim.targetRevisionDigest
  ) {
    return "stale_revision";
  }
  if (observation.headSha !== null) return "stale_head";
  if (observation.mergeBaseSha !== claim.mergeBaseSha) return "stale_base";
  if (
    observation.installationId !== claim.installationId ||
    observation.repositoryId !== claim.repositoryId ||
    observation.subjectNumber !== claim.subjectNumber ||
    observation.policyHash !== claim.policyHash ||
    observation.configurationHash !== claim.configurationHash
  ) {
    return "stale_policy";
  }
  return null;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new IssueCommentPublicationError("invalid_github_response");
  }
  return value as Record<string, unknown>;
}

function decimal(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  throw new IssueCommentPublicationError("invalid_github_response");
}

const issueAnalysisMarkerPattern =
  /<!-- grom:issue-analysis:v1 installation=([1-9][0-9]*) repository=([1-9][0-9]*) issue=([1-9][0-9]*) revision=(sha256:[a-f0-9]{64}) -->/g;

type IssueCommentClaim = Pick<
  ClaimedPublicationOutbox,
  | "kind"
  | "operation"
  | "installationId"
  | "repositoryId"
  | "subjectNumber"
  | "baseSha"
  | "headSha"
  | "mergeBaseSha"
  | "policyHash"
  | "configurationHash"
  | "targetRevisionDigest"
  | "payload"
  | "payloadDigest"
  | "predecessorRemoteId"
>;

function markerMatches(body: string, claim: IssueCommentClaim): boolean {
  if (claim.targetRevisionDigest === null) return false;
  for (const match of body.matchAll(issueAnalysisMarkerPattern)) {
    if (
      match[1] === claim.installationId &&
      match[2] === claim.repositoryId &&
      match[3] === String(claim.subjectNumber) &&
      match[4] === claim.targetRevisionDigest
    )
      return true;
  }
  return false;
}

export class GitHubIssueCommentPublisher implements GitHubPublicationTransport {
  readonly #api: GitHubTriageApi;
  readonly #appSlug: string;
  readonly #policyHash: string | undefined;
  readonly #configurationHash: string | undefined;

  constructor(options: {
    readonly api: GitHubTriageApi;
    readonly appSlug: string;
    readonly policyHash?: string;
    readonly configurationHash?: string;
  }) {
    this.#api = options.api;
    this.#appSlug = options.appSlug;
    this.#policyHash = options.policyHash;
    this.#configurationHash = options.configurationHash;
  }

  async observe(claim: ClaimedPublicationOutbox): Promise<PublicationAuthorityObservation> {
    return this.#observe(claim);
  }

  async #observe(claim: IssueCommentClaim): Promise<PublicationAuthorityObservation> {
    return (
      await observeGitHubIssue(this.#api, {
        installationId: claim.installationId,
        repositoryId: claim.repositoryId,
        subjectNumber: claim.subjectNumber,
        policyHash: this.#policyHash ?? claim.policyHash,
        configurationHash: this.#configurationHash ?? claim.configurationHash,
        appSlug: this.#appSlug,
      })
    ).observation;
  }

  async publish(
    claim: ClaimedPublicationOutbox,
    observation: PublicationAuthorityObservation,
  ): Promise<string> {
    return (await this.#publish(claim, observation)).remoteArtifactId;
  }

  async publishAnalysis(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly baseSha: string;
    readonly policyHash: string;
    readonly configurationHash: string;
    readonly targetRevisionDigest: string;
    readonly plan: IssueAnalysisCommentPlan;
  }): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
  }> {
    const payload = {
      version: input.plan.version,
      identity: input.plan.identity,
      outcome: input.plan.outcome,
      body: input.plan.body,
    };
    const payloadDigest = digestJson(payload);
    const claim: IssueCommentClaim = {
      kind: "issue_comment",
      operation: "create",
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      subjectNumber: input.issueNumber,
      baseSha: input.baseSha,
      headSha: input.baseSha,
      mergeBaseSha: null,
      policyHash: input.policyHash,
      configurationHash: input.configurationHash,
      targetRevisionDigest: input.targetRevisionDigest,
      payload,
      payloadDigest,
      predecessorRemoteId: null,
    };
    const observation = await this.#observe(claim);
    if (observation.targetRevisionDigest !== input.targetRevisionDigest) {
      throw new IssueCommentPublicationError("publication_precondition_failed");
    }
    return this.#publish(claim, observation);
  }

  async execute(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
  }> {
    const observation = await observe();
    assertPublicationMutationAllowed(claim, observation, leaseIsValid);
    return this.#publish(claim, observation, async () => {
      const current = await observe();
      assertPublicationMutationAllowed(claim, current, leaseIsValid);
      return current;
    });
  }

  async recover(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
  }> {
    const observation = await observe();
    if (claim.recoveryOnly) {
      if (!leaseIsValid()) throw new PublicationLeaseExpiredError();
      this.#assertPayloadIdentity(claim);
    } else {
      assertPublicationMutationAllowed(claim, observation, leaseIsValid);
      this.#assertPayload(claim, observation);
    }
    const { existing } = await this.#findOwned(claim);
    if (existing === undefined) {
      throw new PublicationTransportError("recovery_miss", false);
    }
    const remote = object(existing);
    if (typeof remote.body !== "string" || remote.body !== claim.payload.body) {
      throw new PublicationTransportError("recovery_miss", false);
    }
    return { remoteArtifactId: decimal(remote.id), observation };
  }

  async #publish(
    claim: IssueCommentClaim,
    observation: PublicationAuthorityObservation,
    beforeMutation?: () => Promise<PublicationAuthorityObservation>,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
  }> {
    this.#assertPayload(claim, observation);
    const { root, existing } = await this.#findOwned(claim);
    if (claim.operation === "update") {
      if (existing === undefined) {
        throw new IssueCommentPublicationError("update_target_not_found");
      }
      const id = decimal(object(existing).id);
      const mutationObservation = await beforeMutation?.();
      await this.#request("PATCH", `${root}/issues/comments/${id}`, { body: claim.payload.body });
      return { remoteArtifactId: id, observation: mutationObservation ?? observation };
    }
    if (existing !== undefined) {
      const remote = object(existing);
      if (remote.body !== claim.payload.body) {
        throw new IssueCommentPublicationError("create_target_conflict");
      }
      return { remoteArtifactId: decimal(remote.id), observation };
    }
    const mutationObservation = await beforeMutation?.();
    const created = object(
      await this.#request("POST", `${root}/issues/${String(claim.subjectNumber)}/comments`, {
        body: claim.payload.body,
      }),
    );
    return {
      remoteArtifactId: decimal(created.id),
      observation: mutationObservation ?? observation,
    };
  }

  #assertPayload(claim: IssueCommentClaim, observation: PublicationAuthorityObservation): void {
    if (
      claim.kind !== "issue_comment" ||
      !observation.targetEligible ||
      observation.installationId !== claim.installationId ||
      observation.repositoryId !== claim.repositoryId ||
      observation.subjectNumber !== claim.subjectNumber ||
      claim.baseSha !== claim.headSha ||
      observation.targetRevisionDigest !== claim.targetRevisionDigest ||
      observation.headSha !== null ||
      observation.mergeBaseSha !== null ||
      observation.policyHash !== claim.policyHash ||
      observation.configurationHash !== claim.configurationHash
    ) {
      throw new IssueCommentPublicationError("publication_precondition_failed");
    }
    this.#assertPayloadIdentity(claim);
  }

  #assertPayloadIdentity(claim: IssueCommentClaim): void {
    const identity = object(claim.payload.identity);
    const body = claim.payload.body;
    if (
      claim.kind !== "issue_comment" ||
      digestJson(claim.payload) !== claim.payloadDigest ||
      identity.installationId !== claim.installationId ||
      identity.repositoryId !== claim.repositoryId ||
      identity.issueNumber !== claim.subjectNumber ||
      identity.baseSha !== claim.baseSha ||
      typeof body !== "string" ||
      !markerMatches(body, claim)
    ) {
      throw new IssueCommentPublicationError("publication_payload_invalid");
    }
  }

  async #findOwned(
    claim: IssueCommentClaim,
  ): Promise<{ readonly root: string; readonly existing: unknown | undefined }> {
    const repository = object(await this.#request("GET", `/repositories/${claim.repositoryId}`));
    const owner = String(object(repository.owner).login);
    const name = String(repository.name);
    const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const botLogin = `${this.#appSlug}[bot]`;
    const owned: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const comments = await this.#request(
        "GET",
        `${root}/issues/${String(claim.subjectNumber)}/comments?per_page=100&page=${String(page)}`,
      );
      if (!Array.isArray(comments)) {
        throw new IssueCommentPublicationError("remote_artifact_scan_incomplete");
      }
      for (const value of comments) {
        const comment = object(value);
        const user = comment.user;
        const login =
          user !== null && typeof user === "object" && !Array.isArray(user)
            ? (user as Record<string, unknown>).login
            : undefined;
        if (
          login === botLogin &&
          typeof comment.body === "string" &&
          markerMatches(comment.body, claim)
        ) {
          owned.push(value);
        }
      }
      if (comments.length < 100) {
        break;
      }
    }
    if (owned.length > 1) throw new IssueCommentPublicationError("duplicate_remote_artifact");
    return { root, existing: owned[0] };
  }

  async #request(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    try {
      return await this.#api.request(method, path, body);
    } catch (error) {
      if (error instanceof GitHubRestError) {
        throw new IssueCommentPublicationError(
          `github_http_${String(error.status)}`,
          error.retryable,
        );
      }
      throw error;
    }
  }
}
