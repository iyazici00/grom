import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewEngineRequest } from "./engines/contract.js";
import { assertReconsiderationIdentity, changedReviewComments } from "./review-reconsideration.js";
import { createTestReviewCase } from "./review-workflow.test-helper.js";

test("a reusable review must match the entire revision, tenant, policy and full coverage", () => {
  const review = createTestReviewCase().validatedReview.review;
  const request = {
    runId: "next-review",
    installationId: review.installation_id,
    repository: review.repository,
    pullRequestNumber: review.pull_request.number,
    baseSha: review.base_sha,
    headSha: review.head_sha,
    mergeBaseSha: review.merge_base_sha,
    policyHash: review.policy_hash,
    configurationHash: review.configuration_hash,
    snapshot: { reviewArtifacts: { inventoryDigest: review.coverage.inventory_digest } },
    reconsideration: {
      review,
      sourceReviewUrl: "https://github.com/acme/service/pull/42",
      newComments: [
        {
          locator: "acme/service#42:issue_comment:1",
          actorId: "30",
          createdAt: "2026-09-06T00:00:00Z",
          body: "Please check the caller.",
        },
      ],
    },
  } as unknown as ReviewEngineRequest;
  assert.doesNotThrow(() => assertReconsiderationIdentity(request));
  const reconsideration = request.reconsideration;
  assert.ok(reconsideration);
  for (const field of [
    "installationId",
    "baseSha",
    "headSha",
    "mergeBaseSha",
    "policyHash",
    "configurationHash",
    "runId",
  ] as const) {
    assert.throws(() =>
      assertReconsiderationIdentity({
        ...request,
        [field]: field === "runId" ? review.run_id : "different",
      }),
    );
  }
  assert.throws(() =>
    assertReconsiderationIdentity({
      ...request,
      reconsideration: {
        ...reconsideration,
        review: { ...review, coverage: { ...review.coverage, status: "partial" } },
      },
    }),
  );
  assert.throws(() =>
    assertReconsiderationIdentity({
      ...request,
      repository: { ...review.repository, id: "other-tenant" },
    }),
  );
});

test("comment identity, author, text, authority and deletion define new arguments", () => {
  const previous = {
    locator: "acme/service#42:issue_comment:1",
    actorId: "30",
    createdAt: "2026-09-06T00:00:00Z",
    body: "Original",
  };
  assert.deepEqual(changedReviewComments([previous], [previous]), []);
  const edited = { ...previous, body: "Edited" };
  assert.deepEqual(changedReviewComments([edited], [previous]), [edited]);
  assert.deepEqual(changedReviewComments([], [previous]), [{ ...previous, deleted: true }]);
  const governed = { ...previous, authoritySourceDigest: `sha256:${"a".repeat(64)}` };
  assert.deepEqual(changedReviewComments([governed], [previous]), [governed]);
  assert.deepEqual(changedReviewComments([previous], [governed]), [previous]);
  const added = { ...previous, locator: "acme/service#42:issue_comment:2" };
  assert.deepEqual(changedReviewComments([previous, added], [previous]), [added]);
});
