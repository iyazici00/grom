import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "./engines/contract.js";
import type { GitHubTriageApi } from "./github-triage-context.js";
import { GitHubRestError } from "./github-publication.js";
import {
  GitHubIssueCommentPublisher,
  isRetryableDeliveryFailure,
} from "./github-triage-publication.js";
import { PublicationTransportError } from "./publication.js";
import type {
  ClaimedPublicationOutbox,
  PublicationAuthorityObservation,
} from "./storage/repository.js";

function claim(options?: {
  readonly operation?: "create" | "update";
  readonly revision?: string;
  readonly predecessorRemoteId?: string | null;
}): ClaimedPublicationOutbox {
  const targetRevisionDigest = options?.revision ?? `sha256:${"d".repeat(64)}`;
  const identity = {
    installationId: "10",
    repositoryId: "20",
    issueNumber: 7,
    baseSha: "a".repeat(40),
  };
  const payload = {
    identity,
    body: `Triage\n\n<!-- grom:issue-analysis:v1 installation=10 repository=20 issue=7 revision=${targetRevisionDigest} -->`,
  };
  return {
    outboxId: "outbox-1",
    leaseToken: "lease",
    leaseExpiresAtMs: 10_000,
    publicationId: "publication-1",
    runId: "run-1",
    kind: "issue_comment",
    reviewEvent: null,
    operation: options?.operation ?? "create",
    installationId: "10",
    repositoryId: "20",
    subjectNumber: 7,
    baseSha: identity.baseSha,
    headSha: identity.baseSha,
    mergeBaseSha: null,
    policyHash: `sha256:${"b".repeat(64)}`,
    configurationHash: `sha256:${"c".repeat(64)}`,
    targetRevisionDigest,
    payload,
    payloadDigest: digestJson(payload),
    idempotencyKey: "triage-1",
    predecessorRemoteId: options?.predecessorRemoteId ?? null,
    predecessorReviewEvent: null,
    activeSibling: null,
    attemptCount: 1,
    authorityFailureCount: 0,
    recoveryOnly: true,
    maxAttempts: 1,
    maxRetryBackoffMs: 1000,
  };
}

const observation: PublicationAuthorityObservation = {
  installationId: "10",
  repositoryId: "20",
  subjectNumber: 7,
  baseSha: "a".repeat(40),
  headSha: null,
  mergeBaseSha: null,
  policyHash: `sha256:${"b".repeat(64)}`,
  configurationHash: `sha256:${"c".repeat(64)}`,
  targetEligible: true,
  canDismissOwnReview: false,
};

test("triage recovery is read-only and fails closed when the remote artifact is absent", async () => {
  let mutations = 0;
  const api: GitHubTriageApi = {
    async request(method, path) {
      if (method !== "GET") mutations += 1;
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      return [];
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });
  await assert.rejects(
    publisher.recover(
      claim(),
      async () => observation,
      () => true,
    ),
    (error: unknown) =>
      error instanceof PublicationTransportError && error.code === "recovery_miss",
  );
  assert.equal(mutations, 0);
});

test("triage recovery finds its canonical artifact after the first comment page", async () => {
  const publication = claim();
  let mutations = 0;
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: `human comment ${String(index + 1)}`,
    user: index === 0 ? null : { login: "human" },
  }));
  const api: GitHubTriageApi = {
    async request(method, path) {
      if (method !== "GET") mutations += 1;
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (path.endsWith("page=1")) return structuredClone(firstPage);
      if (path.endsWith("page=2")) {
        return [
          {
            id: 7001,
            body: publication.payload.body,
            user: { login: "grom-app[bot]" },
          },
        ];
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });

  const recovered = await publisher.recover(
    publication,
    async () => observation,
    () => true,
  );

  assert.equal(recovered.remoteArtifactId, "7001");
  assert.equal(mutations, 0);
});

test("triage recovery rejects an old canonical body for a newer persisted update", async () => {
  const publication = claim();
  const oldBody = String(publication.payload.body).replace("Triage", "Old triage");
  const api: GitHubTriageApi = {
    async request(_method, path) {
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (path.endsWith("page=1")) {
        return [
          {
            id: 7001,
            body: oldBody,
            user: { login: "grom-app[bot]" },
          },
        ];
      }
      throw new Error(`unexpected request ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });

  await assert.rejects(
    publisher.recover(
      publication,
      async () => observation,
      () => true,
    ),
    (error: unknown) =>
      error instanceof PublicationTransportError && error.code === "recovery_miss",
  );
});

test("successor revision creates a new comment without changing its predecessor", async () => {
  const publication = claim({
    revision: `sha256:${"e".repeat(64)}`,
    predecessorRemoteId: "7001",
  });
  const predecessor = claim({ revision: `sha256:${"d".repeat(64)}` });
  const comments = [
    {
      id: 7001,
      body: predecessor.payload.body,
      user: { login: "grom-app[bot]" },
    },
  ];
  let posts = 0;
  let patches = 0;
  const api: GitHubTriageApi = {
    async request(method, path, body) {
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path.endsWith("page=1")) return structuredClone(comments);
      if (method === "POST" && path === "/repos/maintainer/grom/issues/7/comments") {
        posts += 1;
        const comment = {
          id: 7002,
          body: (body as { body: string }).body,
          user: { login: "grom-app[bot]" },
        };
        comments.push(comment);
        return structuredClone(comment);
      }
      if (method === "PATCH") patches += 1;
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });

  const published = await publisher.execute(
    publication,
    async () => ({ ...observation, targetRevisionDigest: publication.targetRevisionDigest }),
    () => true,
  );

  assert.equal(published.remoteArtifactId, "7002");
  assert.equal(posts, 1);
  assert.equal(patches, 0);
  assert.equal(comments[0]?.body, predecessor.payload.body);
});

test("same-revision update patches only its exact comment", async () => {
  const publication = claim({
    operation: "update",
    revision: `sha256:${"e".repeat(64)}`,
    predecessorRemoteId: "7001",
  });
  const oldBody = String(publication.payload.body).replace("Triage", "Analysis");
  const comments = [
    {
      id: 7001,
      body: oldBody,
      user: { login: "grom-app[bot]" },
    },
  ];
  let patches = 0;
  const api: GitHubTriageApi = {
    async request(method, path, body) {
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path.endsWith("page=1")) return structuredClone(comments);
      if (method === "PATCH" && path === "/repos/maintainer/grom/issues/comments/7001") {
        patches += 1;
        const comment = comments[0];
        assert.ok(comment);
        comment.body = (body as { body: string }).body;
        return structuredClone(comment);
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });

  const published = await publisher.execute(
    publication,
    async () => ({ ...observation, targetRevisionDigest: publication.targetRevisionDigest }),
    () => true,
  );

  assert.equal(published.remoteArtifactId, "7001");
  assert.equal(patches, 1);
  assert.equal(comments[0]?.body, publication.payload.body);
});

test("same-revision create reuses the exact comment after an unknown POST outcome", async () => {
  const publication = claim();
  let mutations = 0;
  const api: GitHubTriageApi = {
    async request(method, path) {
      if (method !== "GET") mutations += 1;
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (path.endsWith("page=1")) {
        return [
          {
            id: 7001,
            body: publication.payload.body,
            user: { login: "grom-app[bot]" },
          },
        ];
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });

  const published = await publisher.execute(
    publication,
    async () => ({ ...observation, targetRevisionDigest: publication.targetRevisionDigest }),
    () => true,
  );

  assert.equal(published.remoteArtifactId, "7001");
  assert.equal(mutations, 0);
});

test("legacy triage marker is not treated as an owned revision comment", async () => {
  const publication = claim();
  const legacyMarker = Buffer.from(
    JSON.stringify({
      version: "grom-triage-marker.v1",
      installationId: "10",
      repositoryId: "20",
      issueNumber: 7,
      baseSha: "a".repeat(40),
    }),
  ).toString("base64url");
  const comments = [
    {
      id: 7001,
      body: `Old triage\n\n<!-- grom:triage:v1 ${legacyMarker} -->`,
      user: { login: "grom-app[bot]" },
    },
  ];
  let posts = 0;
  const api: GitHubTriageApi = {
    async request(method, path, body) {
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path.endsWith("page=1")) return structuredClone(comments);
      if (method === "POST" && path === "/repos/maintainer/grom/issues/7/comments") {
        posts += 1;
        return {
          id: 7002,
          body: (body as { body: string }).body,
          user: { login: "grom-app[bot]" },
        };
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });

  const published = await publisher.execute(
    publication,
    async () => ({ ...observation, targetRevisionDigest: publication.targetRevisionDigest }),
    () => true,
  );

  assert.equal(published.remoteArtifactId, "7002");
  assert.equal(posts, 1);
  assert.equal(comments[0]?.body, `Old triage\n\n<!-- grom:triage:v1 ${legacyMarker} -->`);
});

test("the 1000th comment remains discoverable for its same-revision update", async () => {
  const analysis = claim();
  const comments = Array.from({ length: 999 }, (_, index) => ({
    id: index + 1,
    body: `human comment ${String(index + 1)}`,
    user: { login: "human" },
  }));
  let posts = 0;
  let patches = 0;
  const api: GitHubTriageApi = {
    async request(method, path, body) {
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET") {
        const page = Number(new URL(path, "https://github.invalid").searchParams.get("page"));
        return structuredClone(comments.slice((page - 1) * 100, page * 100));
      }
      if (method === "POST" && path === "/repos/maintainer/grom/issues/7/comments") {
        posts += 1;
        const comment = {
          id: 7001,
          body: (body as { body: string }).body,
          user: { login: "grom-app[bot]" },
        };
        comments.push(comment);
        return structuredClone(comment);
      }
      if (method === "PATCH" && path === "/repos/maintainer/grom/issues/comments/7001") {
        patches += 1;
        const comment = comments[999];
        assert.ok(comment);
        comment.body = (body as { body: string }).body;
        return structuredClone(comment);
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    async requestText() {
      throw new Error("unexpected text request");
    },
  };
  const publisher = new GitHubIssueCommentPublisher({ api, appSlug: "grom-app" });
  const observe = async () => ({
    ...observation,
    targetRevisionDigest: analysis.targetRevisionDigest,
  });

  const created = await publisher.execute(analysis, observe, () => true);
  const specificationPayload = {
    ...analysis.payload,
    body: String(analysis.payload.body).replace("Triage", "Specification"),
  };
  const specification = {
    ...analysis,
    operation: "update" as const,
    payload: specificationPayload,
    payloadDigest: digestJson(specificationPayload),
    predecessorRemoteId: created.remoteArtifactId,
  };
  const updated = await publisher.execute(specification, observe, () => true);

  assert.equal(updated.remoteArtifactId, "7001");
  assert.equal(posts, 1);
  assert.equal(patches, 1);
  assert.equal(comments.length, 1000);
  assert.equal(comments[999]?.body, specificationPayload.body);
});

test("retry classification accepts transient observation errors and rejects secondary rate limits", () => {
  // GitHub observation bypasses the publication transport and can fail before the mutation. Both
  // paths must classify the same GitHubRestError consistently.
  assert.equal(isRetryableDeliveryFailure(new GitHubRestError(503)), true);
  assert.equal(isRetryableDeliveryFailure(new GitHubRestError(408)), true);
  assert.equal(isRetryableDeliveryFailure(new GitHubRestError(429)), false);
  assert.equal(isRetryableDeliveryFailure(new GitHubRestError(404)), false);
  assert.equal(isRetryableDeliveryFailure(new Error("socket hang up")), false);
});
