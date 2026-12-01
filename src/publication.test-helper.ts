import { digestJson } from "./engines/contract.js";
import {
  assertPublicationAcknowledgementAllowed,
  assertPublicationMutationAllowed,
  type GitHubPublicationTransport,
  PublicationLeaseExpiredError,
  PublicationTransportError,
} from "./publication.js";
import type {
  ClaimedPublicationOutbox,
  PublicationAuthorityObservation,
} from "./storage/repository.js";

interface FakeArtifact {
  readonly remoteArtifactId: string;
  readonly owner: "grom" | "human";
  readonly kind: "review" | "check_run";
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly headSha: string;
  readonly payloadDigest: string;
  readonly state: "active" | "dismissed";
}

interface FakeRemoteState {
  readonly artifacts: Map<string, FakeArtifact>;
  readonly idempotency: Map<
    string,
    { readonly payloadDigest: string; readonly remoteArtifactId: string }
  >;
  nextId: number;
}

export class FakeGitHubPublicationTransport implements GitHubPublicationTransport {
  readonly #remote: FakeRemoteState;

  constructor(remote?: FakeRemoteState) {
    this.#remote = remote ?? {
      artifacts: new Map(),
      idempotency: new Map(),
      nextId: 1,
    };
  }

  reconnect(): FakeGitHubPublicationTransport {
    return new FakeGitHubPublicationTransport(this.#remote);
  }

  seedHumanArtifact(artifact: Omit<FakeArtifact, "owner" | "state">): void {
    this.#remote.artifacts.set(artifact.remoteArtifactId, {
      ...structuredClone(artifact),
      owner: "human",
      state: "active",
    });
  }

  snapshot(): readonly FakeArtifact[] {
    return structuredClone([...this.#remote.artifacts.values()]).sort((left, right) =>
      left.remoteArtifactId < right.remoteArtifactId
        ? -1
        : left.remoteArtifactId > right.remoteArtifactId
          ? 1
          : 0,
    );
  }

  #inlineArtifacts(
    claim: ClaimedPublicationOutbox,
    remoteArtifactId: string,
  ): readonly { readonly findingId: string; readonly remoteCommentId: string }[] | undefined {
    if (claim.kind !== "review") return undefined;
    const review = claim.payload.review;
    if (review === null || Array.isArray(review) || typeof review !== "object") return undefined;
    const comments = (review as Record<string, unknown>).inlineComments;
    if (!Array.isArray(comments)) return undefined;
    return comments.map((value) => {
      const findingId = (value as Record<string, unknown>).findingId;
      if (typeof findingId !== "string") {
        throw new PublicationTransportError("invalid_fake_inline_finding", false);
      }
      return { findingId, remoteCommentId: `${remoteArtifactId}:inline:${findingId}` };
    });
  }

  async execute(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts?: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }> {
    if (claim.kind === "issue_comment") {
      throw new PublicationTransportError("unsupported_publication_kind", false);
    }
    const observation = await observe();
    const payloadDigest = digestJson(claim.payload);
    if (payloadDigest !== claim.payloadDigest) {
      throw new PublicationTransportError("payload_digest_mismatch", false);
    }
    const replay = this.#remote.idempotency.get(claim.idempotencyKey);
    if (replay !== undefined) {
      assertPublicationAcknowledgementAllowed(claim, observation, leaseIsValid);
      if (replay.payloadDigest !== payloadDigest) {
        throw new PublicationTransportError("idempotency_payload_conflict", false);
      }
      const inlineArtifacts = this.#inlineArtifacts(claim, replay.remoteArtifactId);
      return {
        remoteArtifactId: replay.remoteArtifactId,
        observation,
        ...(inlineArtifacts === undefined ? {} : { inlineArtifacts }),
      };
    }

    assertPublicationMutationAllowed(claim, observation, leaseIsValid);
    const predecessor =
      claim.predecessorRemoteId === null
        ? undefined
        : this.#remote.artifacts.get(claim.predecessorRemoteId);
    if (
      claim.predecessorRemoteId !== null &&
      (predecessor === undefined ||
        predecessor.owner !== "grom" ||
        predecessor.state !== "active" ||
        predecessor.kind !== claim.kind ||
        predecessor.installationId !== claim.installationId ||
        predecessor.repositoryId !== claim.repositoryId ||
        predecessor.subjectNumber !== claim.subjectNumber ||
        predecessor.headSha !== claim.headSha)
    ) {
      throw new PublicationTransportError("predecessor_not_owned", false);
    }
    let remoteArtifactId: string;
    if (claim.operation === "update") {
      if (predecessor === undefined) {
        throw new PublicationTransportError("predecessor_missing", false);
      }
      remoteArtifactId = predecessor.remoteArtifactId;
      this.#remote.artifacts.set(remoteArtifactId, { ...predecessor, payloadDigest });
    } else {
      remoteArtifactId = `fake-${claim.kind}-${String(this.#remote.nextId)}`;
      this.#remote.nextId += 1;
      this.#remote.artifacts.set(remoteArtifactId, {
        remoteArtifactId,
        owner: "grom",
        kind: claim.kind,
        installationId: claim.installationId,
        repositoryId: claim.repositoryId,
        subjectNumber: claim.subjectNumber,
        headSha: claim.headSha,
        payloadDigest,
        state: "active",
      });
    }
    this.#remote.idempotency.set(claim.idempotencyKey, { payloadDigest, remoteArtifactId });
    const inlineArtifacts = this.#inlineArtifacts(claim, remoteArtifactId);
    return {
      remoteArtifactId,
      observation,
      ...(inlineArtifacts === undefined ? {} : { inlineArtifacts }),
    };
  }

  async recover(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts?: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }> {
    const observation = await observe();
    if (claim.recoveryOnly) {
      if (!leaseIsValid()) throw new PublicationLeaseExpiredError();
    } else {
      assertPublicationMutationAllowed(claim, observation, leaseIsValid);
    }
    const replay = this.#remote.idempotency.get(claim.idempotencyKey);
    if (replay === undefined) throw new PublicationTransportError("recovery_miss", false);
    if (replay.payloadDigest !== claim.payloadDigest) {
      throw new PublicationTransportError("idempotency_payload_conflict", false);
    }
    const inlineArtifacts = this.#inlineArtifacts(claim, replay.remoteArtifactId);
    return {
      remoteArtifactId: replay.remoteArtifactId,
      observation,
      ...(inlineArtifacts === undefined ? {} : { inlineArtifacts }),
    };
  }

  async compensate(
    claim: ClaimedPublicationOutbox,
    sibling: NonNullable<ClaimedPublicationOutbox["activeSibling"]>,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<PublicationAuthorityObservation> {
    const observation = await observe();
    assertPublicationMutationAllowed(claim, observation, leaseIsValid);
    const artifact = this.#remote.artifacts.get(sibling.remoteArtifactId);
    if (
      artifact === undefined ||
      artifact.owner !== "grom" ||
      (artifact.state !== "active" && artifact.state !== "dismissed") ||
      artifact.kind !== sibling.kind ||
      artifact.installationId !== claim.installationId ||
      artifact.repositoryId !== claim.repositoryId ||
      artifact.subjectNumber !== claim.subjectNumber ||
      artifact.headSha !== claim.headSha
    ) {
      throw new PublicationTransportError("compensation_target_not_owned", false);
    }
    if (artifact.state === "active") {
      this.#remote.artifacts.set(artifact.remoteArtifactId, { ...artifact, state: "dismissed" });
    }
    return observation;
  }
}
