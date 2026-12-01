import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GitHubRestApi } from "./github-publication.js";
import { refreshReviewFeedback } from "./github-review-feedback.js";
import type { CoordinatorRepository, ReviewFeedbackTarget } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

const fingerprint = `sha256:${"a".repeat(64)}`;

function targetFor(
  remoteCommentId: string,
  normalizedFingerprint = fingerprint,
): ReviewFeedbackTarget {
  return {
    runId: "run-prior",
    remoteCommentId,
    normalizedFingerprint,
    category: "correctness",
    locationJson: '{"type":"diff","path":"src/example.ts","side":"RIGHT","line":10}',
    claim: "The changed assignment bypasses the guard.",
  };
}

function feedbackRepository(
  repository: CoordinatorRepository,
  targets: readonly ReviewFeedbackTarget[],
): CoordinatorRepository {
  return new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "listReviewFeedbackTargets") return () => targets;
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function withRepository(
  run: (repository: CoordinatorRepository) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-feedback-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  try {
    await run(repository);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function apiFor(
  reactions: readonly Record<string, unknown>[],
  permissions: Readonly<Record<string, string>>,
): GitHubRestApi {
  return {
    async request(method, path) {
      assert.equal(method, "GET");
      if (path.endsWith("/reactions?per_page=100&page=1")) return reactions;
      const actor = /\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1];
      if (actor !== undefined) {
        return { permission: permissions[decodeURIComponent(actor)] ?? "read" };
      }
      throw new Error(`unexpected request ${path}`);
    },
  };
}

test("authorized thumbs-down stays negative feedback", async () => {
  await withRepository(async (storage) => {
    const repository = feedbackRepository(storage, [targetFor("7001")]);
    const result = await refreshReviewFeedback({
      api: apiFor([{ content: "-1", user: { login: "maintainer" } }], {
        maintainer: "write",
      }),
      repository,
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectNumber: 6,
    });

    assert.deepEqual(result.entries, [
      {
        normalizedFingerprint: fingerprint,
        disposition: "negative",
        useful: 0,
        negative: 1,
        unclear: 0,
        category: "correctness",
        location: { type: "diff", path: "src/example.ts", side: "RIGHT", line: 10 },
        claim: "The changed assignment bypasses the guard.",
      },
    ]);
    assert.equal("suppressed" in result, false);
  });
});

test("authorized thumbs-up is useful feedback", async () => {
  await withRepository(async (storage) => {
    const result = await refreshReviewFeedback({
      api: apiFor([{ content: "+1", user: { login: "maintainer" } }], {
        maintainer: "maintain",
      }),
      repository: feedbackRepository(storage, [targetFor("7001")]),
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectNumber: 6,
    });

    assert.equal(result.entries[0]?.disposition, "useful");
  });
});

test("conflicting authorized reactions remain context", async () => {
  await withRepository(async (storage) => {
    const result = await refreshReviewFeedback({
      api: apiFor(
        [
          { content: "+1", user: { login: "maintainer" } },
          { content: "-1", user: { login: "maintainer" } },
        ],
        { maintainer: "admin" },
      ),
      repository: feedbackRepository(storage, [targetFor("7001")]),
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectNumber: 6,
    });

    assert.equal(result.entries[0]?.disposition, "conflicting");
  });
});

test("all prior finding targets are refreshed without a count cap", async () => {
  await withRepository(async (storage) => {
    const targets = Array.from({ length: 65 }, (_, index) =>
      targetFor(String(7_001 + index), `sha256:${index.toString(16).padStart(64, "0")}`),
    );
    const result = await refreshReviewFeedback({
      api: apiFor([], {}),
      repository: feedbackRepository(storage, targets),
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectNumber: 6,
    });

    assert.equal(result.entries.length, 65);
  });
});

test("feedback pagination reconciles only after the first non-full page", async () => {
  await withRepository(async (storage) => {
    const firstPage = Array.from({ length: 100 }, () => ({
      content: "heart",
      user: { login: "reader" },
    }));
    const api: GitHubRestApi = {
      async request(method, path) {
        assert.equal(method, "GET");
        if (path.endsWith("page=1")) return firstPage;
        if (path.endsWith("page=2")) {
          return [{ content: "+1", user: { login: "maintainer" } }];
        }
        if (path.endsWith("/collaborators/maintainer/permission")) {
          return { permission: "maintain" };
        }
        throw new Error(`unexpected request ${path}`);
      },
    };
    const result = await refreshReviewFeedback({
      api,
      repository: feedbackRepository(storage, [targetFor("7001")]),
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectNumber: 6,
    });

    assert.equal(result.entries[0]?.disposition, "useful");
  });
});

test("deleted and unauthorized accounts do not classify feedback", async () => {
  await withRepository(async (storage) => {
    const result = await refreshReviewFeedback({
      api: apiFor(
        [
          { content: "-1", user: null },
          { content: "-1" },
          { content: "-1", user: { login: "reader" } },
        ],
        { reader: "read" },
      ),
      repository: feedbackRepository(storage, [targetFor("7001")]),
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectNumber: 6,
    });

    assert.equal(result.entries[0]?.disposition, "unclear");
    assert.equal(result.entries[0]?.negative, 0);
  });
});
