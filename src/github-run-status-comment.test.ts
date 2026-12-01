import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digestJson } from "./engines/contract.js";
import { GromConfigError } from "./grom-config.js";
import {
  GitHubRunStatusCommentPublisher,
  type RunStatusCommentPlan,
  runFailureReasonCode,
  runFailureRejectedEntry,
} from "./github-run-status-comment.js";
import { GitHubRestError, type GitHubRestApi } from "./github-publication.js";
import type { RunStatusIdentity } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

test("accepted workflow failure gets one canonical subject mutation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const mutations: Array<{ method: string; path: string }> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET") return comments;
      mutations.push({ method, path });
      const request = body as { body: string };
      if (method === "POST") {
        const comment = {
          id: 7001,
          body: request.body,
          user: { login: "grom-app[bot]" },
        };
        comments.push(comment);
        return comment;
      }
      const existing = comments[0] as Record<string, unknown>;
      existing.body = request.body;
      return existing;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
        runId: "run-failed",
        reasonCode: "provider_unavailable",
      }),
      "7001",
    );
    assert.equal(mutations.length, 1);
    assert.match(String(comments[0]?.body), /GROM could not complete the task/u);
    assert.match(String(comments[0]?.body), /even after a failed reconsideration/u);
    assert.match(String(comments[0]?.body), /grom:run-status:v1/u);
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
        runId: "run-failed-again",
        reasonCode: "timeout",
      }),
      "7001",
    );
    assert.deepEqual(
      mutations.map(({ method }) => method),
      ["POST", "PATCH"],
    );
    assert.match(String(comments[0]?.body), /`timeout`/u);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
      })?.mutationAttempts,
      1,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed new run moves the subject status below later comments", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-surface-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const mutations: string[] = [];
  let nextId = 7001;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET") return structuredClone(comments);
      mutations.push(`${method} ${path}`);
      const id = Number(path.split("/").at(-1));
      if (method === "DELETE") {
        comments.splice(
          comments.findIndex((comment) => comment.id === id),
          1,
        );
        return null;
      }
      const text = (body as { body: string }).body;
      if (method === "POST") {
        const comment = { id: nextId++, body: text, user: { login: "grom-app[bot]" } };
        comments.push(comment);
        return structuredClone(comment);
      }
      const existing = comments.find((comment) => comment.id === id);
      assert.ok(existing);
      existing.body = text;
      return structuredClone(existing);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  const fail = (runId: string) =>
    publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "pull_request",
      subjectNumber: 6,
      identity: { kind: "subject" },
      runId,
      reasonCode: "invalid_model_output",
    });
  try {
    assert.equal(await fail("run-first"), "7001");
    comments.push({ id: 7100, body: "/grom review", user: { login: "human" } });
    assert.equal(await fail("run-second"), "7002");
    assert.equal(await fail("run-third"), "7002");
    assert.deepEqual(mutations, [
      "POST /repos/maintainer/grom/issues/6/comments",
      "DELETE /repos/maintainer/grom/issues/comments/7001",
      "POST /repos/maintainer/grom/issues/6/comments",
      "PATCH /repos/maintainer/grom/issues/comments/7002",
    ]);
    assert.deepEqual(
      comments.map(({ id }) => id),
      [7100, 7002],
    );
    assert.match(comments[1]?.body ?? "", /run-third/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a status that disappears before DELETE is still published at the bottom of the timeline", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-vanished-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const mutations: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET") return structuredClone(comments);
      mutations.push(`${method} ${path}`);
      if (method === "DELETE") {
        comments.splice(0, 1);
        throw new GitHubRestError(404);
      }
      const comment = {
        id: 7001 + mutations.filter((mutation) => mutation.startsWith("POST")).length - 1,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  const fail = (runId: string) =>
    publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "pull_request",
      subjectNumber: 6,
      identity: { kind: "subject" },
      runId,
      reasonCode: "invalid_model_output",
    });
  try {
    assert.equal(await fail("run-first"), "7001");
    comments.push({ id: 7100, body: "/grom review", user: { login: "human" } });
    assert.equal(await fail("run-second"), "7002");
    assert.deepEqual(mutations, [
      "POST /repos/maintainer/grom/issues/6/comments",
      "DELETE /repos/maintainer/grom/issues/comments/7001",
      "POST /repos/maintainer/grom/issues/6/comments",
    ]);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
      })?.state,
      "active",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function statusThread(
  scenario: (input: {
    readonly comments: Array<{ id: number; body: string; user: { login: string } }>;
    readonly timeline: Array<{ event: string; id: number }>;
    readonly mutations: string[];
    readonly fail: (runId: string) => Promise<string | null>;
  }) => Promise<void>,
  deleteStatus?: number,
  timelineStatus?: number,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-thread-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const timeline: Array<{ event: string; id: number }> = [];
  const mutations: string[] = [];
  let nextId = 7001;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET" && path.includes("/timeline?")) {
        if (timelineStatus === 200) return {};
        if (timelineStatus !== undefined) throw new GitHubRestError(timelineStatus);
        return structuredClone(timeline);
      }
      if (method === "GET") return structuredClone(comments);
      mutations.push(`${method} ${path}`);
      const id = Number(path.split("/").at(-1));
      if (method === "DELETE") {
        if (deleteStatus !== undefined) throw new GitHubRestError(deleteStatus);
        comments.splice(
          comments.findIndex((comment) => comment.id === id),
          1,
        );
        return null;
      }
      const text = (body as { body: string }).body;
      if (method === "POST") {
        const comment = { id: nextId++, body: text, user: { login: "grom-app[bot]" } };
        comments.push(comment);
        timeline.push({ event: "commented", id: comment.id });
        return structuredClone(comment);
      }
      const existing = comments.find((comment) => comment.id === id);
      assert.ok(existing);
      existing.body = text;
      return structuredClone(existing);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    await scenario({
      comments,
      timeline,
      mutations,
      fail: (runId) =>
        publisher.publishFailure({
          installationId: "10",
          repositoryId: "20",
          repositoryOwner: "maintainer",
          repositoryName: "grom",
          subjectType: "pull_request",
          subjectNumber: 6,
          identity: { kind: "subject" },
          runId,
          reasonCode: "invalid_model_output",
        }),
    });
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a review posted below the status also moves it to the bottom of the timeline", async () => {
  await statusThread(async ({ timeline, mutations, fail }) => {
    assert.equal(await fail("run-first"), "7001");
    timeline.push({ event: "reviewed", id: 9001 });
    assert.equal(await fail("run-second"), "7002");
    assert.equal(await fail("run-third"), "7002");
    assert.deepEqual(mutations, [
      "POST /repos/maintainer/grom/issues/6/comments",
      "DELETE /repos/maintainer/grom/issues/comments/7001",
      "POST /repos/maintainer/grom/issues/6/comments",
      "PATCH /repos/maintainer/grom/issues/comments/7002",
    ]);
  });
});

test("a failed DELETE keeps the status visible by editing it in place", async () => {
  await statusThread(async ({ comments, mutations, fail }) => {
    assert.equal(await fail("run-first"), "7001");
    comments.push({ id: 7100, body: "/grom review", user: { login: "human" } });
    assert.equal(await fail("run-second"), "7001");
    assert.deepEqual(mutations, [
      "POST /repos/maintainer/grom/issues/6/comments",
      "DELETE /repos/maintainer/grom/issues/comments/7001",
      "PATCH /repos/maintainer/grom/issues/comments/7001",
    ]);
    assert.match(comments[0]?.body ?? "", /run-second/u);
  }, 403);
});

test("a failed timeline read keeps the status visible by editing it in place", async () => {
  await statusThread(
    async ({ mutations, fail }) => {
      assert.equal(await fail("run-first"), "7001");
      assert.equal(await fail("run-second"), "7001");
      assert.deepEqual(mutations, [
        "POST /repos/maintainer/grom/issues/6/comments",
        "PATCH /repos/maintainer/grom/issues/comments/7001",
      ]);
    },
    undefined,
    503,
  );
});

test("a non-array timeline response keeps the status visible", async () => {
  await statusThread(
    async ({ mutations, fail }) => {
      assert.equal(await fail("run-first"), "7001");
      assert.equal(await fail("run-second"), "7001");
      assert.deepEqual(mutations, [
        "POST /repos/maintainer/grom/issues/6/comments",
        "PATCH /repos/maintainer/grom/issues/comments/7001",
      ]);
    },
    undefined,
    200,
  );
});

test("the failure comment reports what the whole run spent, not its last invocation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-usage-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  const runId = "run-two-invocations";
  const digest = (character: string) => `sha256:${character.repeat(64)}`;
  const spend = (id: string, weightedTokens: number, atMs: number) => {
    assert.deepEqual(
      repository.reserveModelInvocation({
        id,
        runId,
        installationId: "10",
        repositoryId: "20",
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: 6,
        reviewInput: {
          version: "review-analysis-input.v1",
          contextManifest: {},
          contextManifestDigest: digestJson({}),
          inventory: [],
          inventoryDigest: digestJson([]),
          changedCount: 0,
          diffDigest: digest("1"),
          requestPromptDigest: digest("2"),
        },
        quotaVisibility: "not_applicable",
        windowMs: 1_000,
        repositoryLimit: 4,
        instanceLimit: 4,
        atMs,
      }),
      { admitted: true },
    );
    repository.completeModelInvocation({
      id,
      usage: { weightedTokens, toolCalls: 0, costMicrounits: 0 },
      responseDigest: digest("3"),
      toolTrace: [],
      toolTraceDigest: digestJson([]),
      analysisCondition: "complete",
      providerPromptDigest: digest("4"),
      atMs: atMs + 1,
    });
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    spend(`${runId}:invocation`, 23_322, 10);
    spend(`${runId}:invocation:2`, 2_000, 20);
    assert.deepEqual(repository.getRunInvocationUsage(runId), {
      status: "measured",
      weightedTokens: 25_322,
      incomplete: false,
    });
    await publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "pull_request",
      subjectNumber: 6,
      identity: { kind: "subject" },
      runId,
      reasonCode: "invalid_model_output",
    });
    assert.match(String(comments[0]?.body), /\*\*Usage:\*\* 25322 weighted tokens/u);

    // Combining measured and unmeasured repair invocations gives a lower bound.
    assert.deepEqual(
      repository.reserveModelInvocation({
        id: `${runId}:invocation:repair:2`,
        runId,
        installationId: "10",
        repositoryId: "20",
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: 6,
        reviewInput: {
          version: "review-analysis-input.v1",
          contextManifest: {},
          contextManifestDigest: digestJson({}),
          inventory: [],
          inventoryDigest: digestJson([]),
          changedCount: 0,
          diffDigest: digest("1"),
          requestPromptDigest: digest("5"),
        },
        quotaVisibility: "not_applicable",
        windowMs: 1_000,
        repositoryLimit: 4,
        instanceLimit: 4,
        atMs: 30,
      }),
      { admitted: true },
    );
    repository.failModelInvocation({
      id: `${runId}:invocation:repair:2`,
      failureCode: "provider_unavailable",
      cancelled: false,
      atMs: 31,
    });
    assert.deepEqual(repository.getRunInvocationUsage(runId), {
      status: "measured",
      weightedTokens: 25_322,
      incomplete: true,
    });
    await publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "pull_request",
      subjectNumber: 6,
      identity: { kind: "subject" },
      runId,
      reasonCode: "invalid_model_output",
    });
    assert.match(String(comments.at(-1)?.body), /\*\*Usage:\*\* at least 25322 weighted tokens/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed status mutation is durable and never recurses", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-failed-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  let mutations = 0;
  let offline = true;
  let now = 100;
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, requestPath, body) {
      if (method === "GET" && requestPath === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && requestPath === "/repos/maintainer/grom/issues/7") {
        return { number: 7, state: "open" };
      }
      if (method === "GET") return structuredClone(comments);
      mutations += 1;
      if (offline) throw new TypeError("offline");
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
        runId: "run-failed",
        reasonCode: "context_too_large",
      }),
      null,
    );
    assert.equal(mutations, 1);
    assert.equal(await publisher.recoverInterrupted(), 0);
    offline = false;
    now = 30_101;
    assert.equal(await publisher.recoverInterrupted(1), 1);
    assert.equal(mutations, 2);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
      })?.state,
      "active",
    );
  } finally {
    await repository.close();
  }
  const Database = (await import("better-sqlite3")).default;
  const database = new Database(path, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare("SELECT state, mutation_attempts AS attempts FROM run_status_comments")
        .get(),
      { state: "active", attempts: 2 },
    );
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ambiguous initial status mutation is retried without duplicating the remote comment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-ambiguous-"));
  const path = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(path);
  const comments: Array<Record<string, unknown>> = [];
  let mutationThrows = true;
  const api: GitHubRestApi = {
    async request(method, requestPath, body) {
      if (method === "GET" && requestPath === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && requestPath === "/repos/maintainer/grom/issues/7") {
        return { number: 7, state: "open" };
      }
      if (method === "GET") return structuredClone(comments);
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.splice(0, comments.length, comment);
      if (mutationThrows) {
        mutationThrows = false;
        throw new TypeError("connection reset after request");
      }
      return structuredClone(comment);
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
        runId: "run-ambiguous",
        reasonCode: "process_failed",
      }),
      null,
    );
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
      })?.state,
      "publish_failed",
    );
    now = 30_101;
    assert.equal(await publisher.recoverInterrupted(), 1);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
      })?.state,
      "active",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stale target authority blocks the only status mutation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-stale-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  let mutations = 0;
  const api: GitHubRestApi = {
    async request(method, path) {
      if (method !== "GET") {
        mutations += 1;
        return { id: 1 };
      }
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "closed", draft: false };
      }
      return [];
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
        runId: "run-stale",
        reasonCode: "provider_unavailable",
      }),
      null,
    );
    assert.equal(mutations, 0);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
      })?.retryAtMs,
      null,
    );
    assert.equal(await publisher.recoverInterrupted(), 0);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a rejected command can explain a closed target", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-rejected-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/7") {
        return { number: 7, state: "closed" };
      }
      if (method === "GET") return structuredClone(comments);
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    assert.equal(
      await publisher.publishTerminal({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "issue",
        subjectNumber: 7,
        deliveryId: "delivery-1",
        runId: "request-delivery-1",
        outcome: "rejected",
        reasonCode: "target_ineligible",
      }),
      "7001",
    );
    assert.match(String(comments[0]?.body), /rejected the command/u);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "command", deliveryId: "delivery-1" },
      })?.outcome,
      "rejected",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a rejected command on a closed issue explains itself in plain language", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-issue-closed-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/7") {
        return { number: 7, state: "closed" };
      }
      if (method === "GET") return structuredClone(comments);
      const comment = {
        id: 7002,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    await publisher.publishTerminal({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "issue",
      subjectNumber: 7,
      deliveryId: "delivery-1",
      runId: "request-delivery-1",
      outcome: "rejected",
      reasonCode: "issue_closed",
    });
    assert.match(String(comments[0]?.body), /issue_closed/u);
    assert.match(String(comments[0]?.body), /closed.*reopen it and repeat the command/isu);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("storage planning failure never bypasses the durable publication lease", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-storage-fallback-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/7") {
        return { number: 7, state: "open" };
      }
      if (method === "GET") return structuredClone(comments);
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const failingRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "planRunStatusComment" || property === "getRunInvocationUsage") {
        return () => {
          throw new Error("storage_unavailable");
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository: failingRepository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    await assert.rejects(
      publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
        runId: "request-storage-failure",
        reasonCode: "storage_unavailable",
      }),
      /storage_unavailable/u,
    );
    assert.equal(comments.length, 0);
    assert.equal(
      repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
      }),
      null,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const status of [403, 404, 429, 503]) {
  test(`GitHub ${String(status)} status publication is retried to a visible terminal comment`, async () => {
    const directory = mkdtempSync(join(tmpdir(), `grom-run-status-${String(status)}-`));
    const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
    let now = 100;
    let fail = true;
    const comments: Array<Record<string, unknown>> = [];
    const api: GitHubRestApi = {
      async request(method, path, body) {
        if (method === "GET" && path === "/repositories/20") {
          return { id: 20, name: "grom", owner: { login: "maintainer" } };
        }
        if (method === "GET" && path === "/repos/maintainer/grom/issues/7") {
          return { number: 7, state: "open" };
        }
        if (method === "GET") return structuredClone(comments);
        if (fail) {
          fail = false;
          throw new GitHubRestError(status);
        }
        const comment = {
          id: 7001,
          body: (body as { body: string }).body,
          user: { login: "grom-app[bot]" },
        };
        comments.push(comment);
        return structuredClone(comment);
      },
    };
    const publisher = new GitHubRunStatusCommentPublisher({
      api,
      repository,
      appSlug: "grom-app",
      now: () => now,
    });
    try {
      assert.equal(
        await publisher.publishTerminal({
          installationId: "10",
          repositoryId: "20",
          repositoryOwner: "maintainer",
          repositoryName: "grom",
          subjectType: "issue",
          subjectNumber: 7,
          deliveryId: `delivery-${String(status)}`,
          runId: `request-${String(status)}`,
          outcome: "reused",
          reasonCode: "revision_already_published",
        }),
        null,
      );
      now = 30_101;
      assert.equal(await publisher.recoverInterrupted(), 1);
      assert.equal(comments.length, 1);
      assert.equal(
        repository.getRunStatusComment({
          installationId: "10",
          repositoryId: "20",
          subjectType: "issue",
          subjectNumber: 7,
          identity: { kind: "command", deliveryId: `delivery-${String(status)}` },
        })?.state,
        "active",
      );
    } finally {
      await repository.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("persistent GitHub failure stops after the bounded durable retry budget", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-retry-budget-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  let now = 100;
  let mutations = 0;
  const api: GitHubRestApi = {
    async request(method, path) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/7") {
        return { number: 7, state: "open" };
      }
      if (method === "GET") return [];
      mutations += 1;
      throw new GitHubRestError(503);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    await publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "issue",
      subjectNumber: 7,
      identity: { kind: "subject" },
      runId: "request-retry-budget",
      reasonCode: "provider_unavailable",
    });
    while (true) {
      const retryAtMs = repository.getRunStatusComment({
        installationId: "10",
        repositoryId: "20",
        subjectType: "issue",
        subjectNumber: 7,
        identity: { kind: "subject" },
      })?.retryAtMs;
      if (retryAtMs === null || retryAtMs === undefined) break;
      now = retryAtMs;
      assert.equal(await publisher.recoverInterrupted(), 0);
    }
    const status = repository.getRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "issue",
      subjectNumber: 7,
      identity: { kind: "subject" },
    });
    assert.equal(status?.mutationAttempts, 8);
    assert.equal(status?.retryAtMs, null);
    assert.equal(mutations, 8);
    assert.equal(await publisher.recoverInterrupted(), 0);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed run status is fenced to its exact PR revision", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-revision-"));
  const storage = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  let mutations = 0;
  const repository = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "getRunTargetAuthority") {
        return () => ({
          installationId: "10",
          repositoryId: "20",
          subjectType: "pull_request",
          subjectNumber: 6,
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          mergeBaseSha: "c".repeat(40),
          policyHash: `sha256:${"d".repeat(64)}`,
          configurationHash: `sha256:${"e".repeat(64)}`,
          targetRevisionDigest: `sha256:${"f".repeat(64)}`,
        });
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const api: GitHubRestApi = {
    async request(method, path) {
      if (method !== "GET") {
        mutations += 1;
        return { id: 1 };
      }
      if (path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (path === "/repos/maintainer/grom/pulls/6") {
        return {
          number: 6,
          state: "open",
          draft: false,
          title: "changed",
          body: "body",
          base: { sha: "a".repeat(40), ref: "main" },
          head: { sha: "b".repeat(40), ref: "feature" },
        };
      }
      if (path.includes("/compare/")) {
        return { merge_base_commit: { sha: "c".repeat(40) } };
      }
      return [];
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
        runId: "run-stale-revision",
        reasonCode: "provider_unavailable",
      }),
      null,
    );
    assert.equal(mutations, 0);
  } finally {
    await storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("failed run status updates its Check Run beyond the first page", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-check-page-"));
  const storage = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const mergeBaseSha = "c".repeat(40);
  const repository = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "getRunTargetAuthority") {
        return () => ({
          installationId: "10",
          repositoryId: "20",
          subjectType: "pull_request",
          subjectNumber: 6,
          baseSha,
          headSha,
          mergeBaseSha,
          policyHash: `sha256:${"d".repeat(64)}`,
          configurationHash: `sha256:${"e".repeat(64)}`,
          targetRevisionDigest: digestJson({ baseSha, headSha, mergeBaseSha }),
        });
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const checkPages: string[] = [];
  const mutations: Array<{ readonly method: string; readonly path: string }> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return {
          number: 6,
          state: "open",
          draft: false,
          base: { sha: baseSha, ref: "main" },
          head: { sha: headSha, ref: "feature" },
        };
      }
      if (method === "GET" && path.includes("/compare/")) {
        return { merge_base_commit: { sha: mergeBaseSha } };
      }
      if (method === "GET" && path.includes("/check-runs?")) {
        checkPages.push(path);
        return {
          check_runs: path.endsWith("&page=3")
            ? [
                {
                  id: 2200,
                  external_id: "grom-run-status:run-paginated-check",
                  app: { slug: "grom-app" },
                },
              ]
            : Array.from({ length: 100 }, (_, index) => ({
                id: index + 1,
                external_id:
                  index === 0
                    ? "grom-run-status:run-paginated-check"
                    : `other:${String(index + 1)}`,
                app: { slug: "another-app" },
              })),
        };
      }
      if (method === "GET") return [];
      mutations.push({ method, path });
      if (method === "POST" && path.endsWith("/comments")) {
        return {
          id: 7001,
          body: (body as { body: string }).body,
          user: { login: "grom-app[bot]" },
        };
      }
      return { id: 2200 };
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity: { kind: "subject" },
        runId: "run-paginated-check",
        reasonCode: "provider_unavailable",
      }),
      "7001",
    );
    assert.equal(checkPages.length, 3);
    assert.match(checkPages[1] ?? "", /&page=2$/u);
    assert.match(checkPages[2] ?? "", /&page=3$/u);
    assert.deepEqual(
      mutations.filter(({ path }) => path.includes("/check-runs")),
      [{ method: "PATCH", path: "/repos/maintainer/grom/check-runs/2200" }],
    );
  } finally {
    await storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function simulateInterruptedStatusMutation(
  remoteSurvives: boolean,
  busySubject = false,
  transientRecoveryFailure = false,
  identity: RunStatusIdentity = { kind: "subject" },
): Promise<{
  readonly state: string;
  readonly githubCommentId: string | null;
  readonly retryAtMs: number | null;
  readonly mutations: number;
}> {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-recovery-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = busySubject
    ? Array.from({ length: 1_000 }, (_, index) => ({
        id: index + 1,
        body: `human comment ${String(index + 1)}`,
        user: index === 0 ? null : { login: "human" },
      }))
    : [];
  let mutations = 0;
  let recovering = false;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (recovering && method === "GET") throw new GitHubRestError(503);
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET") {
        const page = Number(new URL(`https://github.test${path}`).searchParams.get("page") ?? "1");
        return structuredClone(comments.slice((page - 1) * 100, page * 100));
      }
      mutations += 1;
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const crashRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "completeRunStatusComment" || property === "failRunStatusComment") {
        return () => {
          throw new Error("simulated_crash");
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const interrupted = new GitHubRunStatusCommentPublisher({
      api,
      repository: crashRepository,
      appSlug: "grom-app",
      now: () => 100,
    });
    await assert.rejects(
      interrupted.publishFailure({
        installationId: "10",
        repositoryId: "20",
        repositoryOwner: "maintainer",
        repositoryName: "grom",
        subjectType: "pull_request",
        subjectNumber: 6,
        identity,
        runId: "run-interrupted",
        reasonCode: "provider_unavailable",
      }),
      /simulated_crash/u,
    );
    if (!remoteSurvives) comments.length = 0;
    repository.reclaimInterruptedMutationLeases(70_000);
    recovering = transientRecoveryFailure;
    const recovery = new GitHubRunStatusCommentPublisher({
      api,
      repository,
      appSlug: "grom-app",
      now: () => 70_001,
    });
    assert.equal(await recovery.recoverInterrupted(), transientRecoveryFailure ? 0 : 1);
    const status = repository.getRunStatusComment({
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 6,
      identity,
    });
    assert.notEqual(status, null);
    return {
      state: status?.state ?? "missing",
      githubCommentId: status?.githubCommentId ?? null,
      retryAtMs: status?.retryAtMs ?? null,
      mutations,
    };
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("restart reconciles a remotely completed status mutation without another mutation", async () => {
  assert.deepEqual(await simulateInterruptedStatusMutation(true), {
    state: "active",
    githubCommentId: "7001",
    retryAtMs: null,
    mutations: 1,
  });
});

test("restart recreates a missing remote status mutation", async () => {
  assert.deepEqual(await simulateInterruptedStatusMutation(false), {
    state: "active",
    githubCommentId: "7001",
    retryAtMs: null,
    mutations: 2,
  });
});

test("restart finds an exact remote status mutation beyond the tenth comment page", async () => {
  assert.deepEqual(await simulateInterruptedStatusMutation(true, true), {
    state: "active",
    githubCommentId: "7001",
    retryAtMs: null,
    mutations: 1,
  });
});

test("transient recovery failure preserves the unknown outcome for a later startup", async () => {
  assert.deepEqual(await simulateInterruptedStatusMutation(true, false, true), {
    state: "publish_failed",
    githubCommentId: null,
    retryAtMs: 130_001,
    mutations: 1,
  });
});

test("invalid repository configuration names itself in the failure notice", () => {
  assert.equal(
    runFailureReasonCode(new GromConfigError(["/triage must NOT have additional properties"])),
    "repository_configuration_invalid",
  );
});

// A GitHub network failure during batch admission used to surface as internal_error.
test("a network failure to GitHub is named apart from a GROM defect", () => {
  assert.equal(
    runFailureReasonCode(
      Object.assign(new TypeError("fetch failed"), { cause: new Error("connect ETIMEDOUT") }),
    ),
    "github_unreachable",
  );
  assert.equal(
    runFailureReasonCode(new TypeError("Cannot read properties of undefined (reading 'id')")),
    "internal_error",
  );
});

test("an automatic triage failure names the network cause and the command to run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-network-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/9") {
        return { number: 9, state: "open" };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7100 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  try {
    await publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType: "issue",
      subjectNumber: 9,
      identity: { kind: "subject" },
      runId: "live-triage-network",
      reasonCode: "github_unreachable",
    });
    const body = String(comments[0]?.body);
    assert.match(body, /`github_unreachable`/u);
    assert.match(body, /\*\*Details:\*\* GitHub did not respond to GROM's network request/u);
    assert.match(body, /repeat `\/grom triage`/u);
    assert.doesNotMatch(body, /check GROM status/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failure notice always offers a retry command", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-successor-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path.startsWith("/repos/maintainer/grom/pulls/")) {
        return {
          number: Number(path.slice(path.lastIndexOf("/") + 1)),
          state: "open",
          draft: false,
        };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7000 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  const notice = {
    installationId: "10",
    repositoryId: "20",
    repositoryOwner: "maintainer",
    repositoryName: "grom",
    subjectType: "pull_request",
    subjectNumber: 6,
    identity: { kind: "subject" },
    reasonCode: "shutdown",
  } as const;
  try {
    await publisher.publishFailure({ ...notice, runId: "run-abandoned" });
    assert.match(String(comments[0]?.body), /repeat/u);
    assert.doesNotMatch(String(comments[0]?.body), /no need to repeat/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a review superseded by a new comment explains what happened without blaming GROM", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-stale-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path.startsWith("/repos/maintainer/grom/pulls/")) {
        return {
          number: Number(path.slice(path.lastIndexOf("/") + 1)),
          state: "open",
          draft: false,
        };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7000 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  const notice = {
    installationId: "10",
    repositoryId: "20",
    repositoryOwner: "maintainer",
    repositoryName: "grom",
    subjectType: "pull_request",
    subjectNumber: 6,
    identity: { kind: "subject" },
    reasonCode: "stale_discussion",
  } as const;
  try {
    await publisher.publishFailure({ ...notice, runId: "run-stale" });
    const body = String(comments[0]?.body);
    assert.match(body, /\*\*Details:\*\* The PR discussion changed while the review was running/u);
    assert.match(body, /repeat `\/grom review`/u);
    assert.doesNotMatch(body, /check GROM status/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a run interrupted by a GROM restart explains the interruption and offers a retry command", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-shutdown-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path.startsWith("/repos/maintainer/grom/pulls/")) {
        return {
          number: Number(path.slice(path.lastIndexOf("/") + 1)),
          state: "open",
          draft: false,
        };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7000 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  const notice = {
    installationId: "10",
    repositoryId: "20",
    repositoryOwner: "maintainer",
    repositoryName: "grom",
    subjectType: "pull_request",
    subjectNumber: 6,
    identity: { kind: "subject" },
    reasonCode: "shutdown",
  } as const;
  try {
    await publisher.publishFailure({ ...notice, runId: "run-shutdown" });
    const body = String(comments[0]?.body);
    assert.match(body, /\*\*Details:\*\* The run was interrupted by a GROM restart/u);
    assert.match(body, /repeat `\/grom review`/u);
    assert.doesNotMatch(body, /check GROM status/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("analysis interrupted by a restart suggests retrying and editing the issue for specification", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-issue-shutdown-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/6") {
        return { number: 6, state: "open" };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7000 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  const notice = {
    installationId: "10",
    repositoryId: "20",
    repositoryOwner: "maintainer",
    repositoryName: "grom",
    subjectType: "issue",
    subjectNumber: 6,
    identity: { kind: "subject" },
    reasonCode: "shutdown",
  } as const;
  try {
    await publisher.publishFailure({ ...notice, runId: "run-issue-shutdown" });
    const body = String(comments[0]?.body);
    assert.match(body, /\*\*Details:\*\* The run was interrupted by a GROM restart/u);
    assert.match(body, /repeat `\/grom triage`/u);
    assert.match(body, /without a specification[^\n]*edit the issue description/u);
    assert.doesNotMatch(body, /check GROM status/u);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function receiptApi(comments: Array<Record<string, unknown>>) {
  const mutations: Array<{ readonly method: string; readonly path: string }> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET") return structuredClone(comments);
      mutations.push({ method, path });
      if (method === "PATCH") {
        const target = comments.find((comment) => path.endsWith(`/${String(comment.id)}`));
        assert.ok(target);
        target.body = (body as { body: string }).body;
        return structuredClone(target);
      }
      const comment = {
        id: 7001 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  return { api, mutations };
}

const receiptTarget = {
  installationId: "10",
  repositoryId: "20",
  repositoryOwner: "maintainer",
  repositoryName: "grom",
  subjectType: "pull_request",
  subjectNumber: 6,
} as const;

test("a slow receipt POST holds the lease against concurrent recovery", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-post-lease-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const firstPost = Promise.withResolvers<void>();
  const firstPostStarted = Promise.withResolvers<void>();
  const comments: Array<Record<string, unknown>> = [];
  let now = 100;
  let posts = 0;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET") return structuredClone(comments);
      assert.equal(method, "POST");
      posts += 1;
      const comment = {
        id: 7000 + posts,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      if (posts === 1) {
        firstPostStarted.resolve();
        await firstPost.promise;
        comments.push(comment);
        return structuredClone(comment);
      }
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    const publication = publisher.publishTerminal({
      ...receiptTarget,
      deliveryId: "delivery-slow-post",
      runId: "request-slow-post",
      outcome: "reused",
      reasonCode: "revision_already_reviewed",
    });
    await firstPostStarted.promise;
    now = 30_100;
    context.mock.timers.tick(30_000);
    now = 70_001;
    const recovered = await publisher.recoverInterrupted();
    firstPost.resolve();
    assert.equal(await publication, "7001");
    assert.equal(recovered, 0);
    assert.equal(posts, 1);
    assert.equal(comments.length, 1);
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-slow-post" },
      })?.state,
      "active",
    );
  } finally {
    firstPost.resolve();
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const [label, response, accepted] of [
  ["renamed", { id: 20, name: "renamed", owner: { login: "new-owner" } }, true],
  ["different id", { id: 21, name: "renamed", owner: { login: "new-owner" } }, false],
  ["missing owner", { id: 20, name: "renamed", owner: {} }, false],
  ["non-string name", { id: 20, name: 7, owner: { login: "new-owner" } }, false],
  ["empty owner", { id: 20, name: "renamed", owner: { login: "" } }, false],
  ["empty name", { id: 20, name: "", owner: { login: "new-owner" } }, false],
] as const) {
  test(`the receipt verifies repository identity and current coordinates (${label})`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "grom-receipt-repository-"));
    const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
    const requests: string[] = [];
    const publisher = new GitHubRunStatusCommentPublisher({
      repository,
      appSlug: "grom-app",
      api: {
        async request(method, path) {
          requests.push(`${method} ${path}`);
          if (method === "GET" && path === "/repositories/20") {
            return response;
          }
          assert.equal(method, "POST");
          assert.equal(path, "/repos/new-owner/renamed/issues/6/comments");
          return { id: 7001 };
        },
      },
    });
    try {
      assert.equal(
        await publisher.publishTerminal({
          ...receiptTarget,
          deliveryId: "delivery-renamed",
          runId: "run-renamed",
          outcome: "reused",
          reasonCode: "already_completed",
        }),
        accepted ? "7001" : null,
      );
      assert.deepEqual(requests, [
        "GET /repositories/20",
        ...(accepted ? ["POST /repos/new-owner/renamed/issues/6/comments"] : []),
      ]);
    } finally {
      await repository.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("a manual command gets a new receipt and leaves the subject status intact", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-receipt-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const { api, mutations } = receiptApi(comments);
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        ...receiptTarget,
        identity: { kind: "subject" },
        runId: "live-review-auto",
        reasonCode: "provider_unavailable",
      }),
      "7001",
    );
    const subjectBody = String(comments[0]?.body);
    assert.equal(
      await publisher.publishTerminal({
        ...receiptTarget,
        deliveryId: "delivery-1",
        runId: "request-delivery-1",
        outcome: "reused",
        reasonCode: "revision_already_reviewed",
        artifactUrl: "https://github.com/maintainer/grom/pull/6#pullrequestreview-1",
      }),
      "7002",
    );
    assert.deepEqual(
      mutations.map(({ method }) => method),
      ["POST", "POST"],
    );
    assert.equal(comments[0]?.body, subjectBody);
    const receipt = String(comments[1]?.body);
    assert.match(receipt, /GROM already completed this task/u);
    assert.match(receipt, /pullrequestreview-1/u);
    assert.match(receipt, /No new inference was started/u);
    assert.match(receipt, /grom:run-status:v2/u);
    const marker = receipt.slice(
      receipt.indexOf("grom:run-status:v2 ") + 19,
      receipt.indexOf(" -->"),
    );
    assert.deepEqual(JSON.parse(Buffer.from(marker, "base64url").toString("utf8")), {
      version: "grom-run-status-marker.v2",
      installationId: "10",
      repositoryId: "20",
      subjectType: "pull_request",
      subjectNumber: 6,
      deliveryId: "delivery-1",
    });
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-1" },
      })?.githubCommentId,
      "7002",
    );
    assert.equal(
      repository.getRunStatusComment({ ...receiptTarget, identity: { kind: "subject" } })
        ?.githubCommentId,
      "7001",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("each command delivery gets one receipt across repeated processing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-receipt-twice-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const { api, mutations } = receiptApi(comments);
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  const receipt = (deliveryId: string) =>
    publisher.publishTerminal({
      ...receiptTarget,
      deliveryId,
      runId: `request-${deliveryId}`,
      outcome: "reused",
      reasonCode: "revision_already_reviewed",
    });
  try {
    assert.equal(await receipt("delivery-1"), "7001");
    assert.equal(await receipt("delivery-2"), "7002");
    assert.equal(await receipt("delivery-1"), "7001");
    assert.deepEqual(
      mutations.map(({ method }) => method),
      ["POST", "POST"],
    );
    assert.notEqual(comments[0]?.body, comments[1]?.body);
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-1" },
      })?.mutationAttempts,
      1,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a receipt is published even if the PR revision changes after the command", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-receipt-moved-"));
  const storage = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const repository = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "getRunTargetAuthority") {
        return () => ({
          installationId: "10",
          repositoryId: "20",
          subjectType: "pull_request",
          subjectNumber: 6,
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          mergeBaseSha: "c".repeat(40),
          policyHash: `sha256:${"d".repeat(64)}`,
          configurationHash: `sha256:${"e".repeat(64)}`,
          targetRevisionDigest: `sha256:${"f".repeat(64)}`,
        });
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const comments: Array<Record<string, unknown>> = [];
  const { api, mutations } = receiptApi(comments);
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  try {
    assert.equal(
      await publisher.publishTerminal({
        ...receiptTarget,
        deliveryId: "delivery-moved",
        runId: "request-delivery-moved",
        outcome: "cancelled",
        reasonCode: "revision_changed",
      }),
      "7001",
    );
    assert.deepEqual(
      mutations.map(({ method, path }) => `${method} ${path}`),
      ["POST /repos/maintainer/grom/issues/6/comments"],
    );
  } finally {
    await storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup recovery finds an existing receipt by its delivery marker", async () => {
  assert.deepEqual(
    await simulateInterruptedStatusMutation(true, false, false, {
      kind: "command",
      deliveryId: "delivery-interrupted",
    }),
    { state: "active", githubCommentId: "7001", retryAtMs: null, mutations: 1 },
  );
});

test("startup recovery posts a receipt if the original POST never reached GitHub", async () => {
  assert.deepEqual(
    await simulateInterruptedStatusMutation(false, false, false, {
      kind: "command",
      deliveryId: "delivery-interrupted",
    }),
    { state: "active", githubCommentId: "7001", retryAtMs: null, mutations: 2 },
  );
});

test("the caller hook schedules the receipt and a hook failure leaves GitHub untouched", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-receipt-planner-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const { api, mutations } = receiptApi(comments);
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => 100,
  });
  const planned: RunStatusCommentPlan[] = [];
  try {
    assert.equal(
      await publisher.publishTerminal({
        ...receiptTarget,
        deliveryId: "delivery-planned",
        runId: "request-delivery-planned",
        outcome: "rejected",
        reasonCode: "target_ineligible",
        plan: (status) => {
          planned.push(status);
          return repository.planRunStatusComment(status);
        },
      }),
      "7001",
    );
    assert.deepEqual(
      planned.map(({ identity, outcome, failureReason }) => ({ identity, outcome, failureReason })),
      [
        {
          identity: { kind: "command", deliveryId: "delivery-planned" },
          outcome: "rejected",
          failureReason: "target_ineligible",
        },
      ],
    );
    assert.equal(
      await publisher.publishTerminal({
        ...receiptTarget,
        deliveryId: "delivery-unplanned",
        runId: "request-delivery-unplanned",
        outcome: "rejected",
        reasonCode: "target_ineligible",
        plan: () => {
          throw new Error("admission batch is not active");
        },
      }),
      null,
    );
    assert.equal(mutations.length, 1);
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-unplanned" },
      }),
      null,
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a lease that expires during scanning defers publication", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-lease-scan-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  let now = 100;
  let slowScan = true;
  const inner = receiptApi(comments);
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (slowScan && method === "GET" && path.includes("/comments?")) now += 61_000;
      return await inner.api.request(method, path, body);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        ...receiptTarget,
        identity: { kind: "subject" },
        runId: "live-review-slow-scan",
        reasonCode: "provider_unavailable",
      }),
      null,
    );
    assert.equal(inner.mutations.length, 0);
    const planned = repository.getRunStatusComment({
      ...receiptTarget,
      identity: { kind: "subject" },
    });
    assert.equal(planned?.state, "planned");
    assert.equal(planned?.lastErrorCode, null);
    slowScan = false;
    assert.equal(await publisher.recoverInterrupted(), 1);
    assert.equal(inner.mutations.length, 1);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("run cancellation schedules a shutdown status for recovery to publish", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-shutdown-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const { api, mutations } = receiptApi(comments);
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    const plan = publisher.planTerminalStatus(
      {
        runId: "live-review-interrupted",
        installationId: "10",
        repositoryId: "20",
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: 6,
        commandDeliveryId: "delivery-shutdown",
        reasonCode: "shutdown",
        outcome: "failed",
      },
      100,
    );
    assert.deepEqual(plan.identity, { kind: "command", deliveryId: "delivery-shutdown" });
    assert.equal(plan.failureReason, "shutdown");
    assert.equal(plan.outcome, "failed");
    assert.equal(plan.leaseExpiresAtMs, 101);
    assert.match(String(plan.body), /`shutdown`/u);
    assert.match(String(plan.body), /grom:run-status:v2/u);
    assert.equal(repository.planRunStatusComment(plan).state, "planned");
    assert.equal(mutations.length, 0);
    now = 102;
    assert.equal(await publisher.recoverInterrupted(), 1);
    assert.deepEqual(
      mutations.map(({ method }) => method),
      ["POST"],
    );
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-shutdown" },
      })?.state,
      "active",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function pagedTimeline(comments: readonly Record<string, unknown>[], path: string) {
  const page = Number(new URL(`https://github.test${path}`).searchParams.get("page") ?? "1");
  return structuredClone(comments.slice((page - 1) * 100, page * 100));
}

const humanTimeline = Array.from({ length: 250 }, (_, index) => ({
  id: index + 1,
  body: `human comment ${String(index + 1)}`,
  user: { login: "human" },
}));

test("scanning a long timeline and check-run list extends the lease and publishes the failure status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-long-scan-"));
  const storage = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const mergeBaseSha = "c".repeat(40);
  const repository = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "getRunTargetAuthority") {
        return () => ({
          installationId: "10",
          repositoryId: "20",
          subjectType: "pull_request",
          subjectNumber: 6,
          baseSha,
          headSha,
          mergeBaseSha,
          policyHash: `sha256:${"d".repeat(64)}`,
          configurationHash: `sha256:${"e".repeat(64)}`,
          targetRevisionDigest: digestJson({ baseSha, headSha, mergeBaseSha }),
        });
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const mutations: string[] = [];
  let now = 100;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return {
          number: 6,
          state: "open",
          draft: false,
          base: { sha: baseSha, ref: "main" },
          head: { sha: headSha, ref: "feature" },
        };
      }
      if (method === "GET" && path.includes("/compare/")) {
        return { merge_base_commit: { sha: mergeBaseSha } };
      }
      if (method === "GET") {
        now += 40_000;
        if (!path.includes("/check-runs?")) return pagedTimeline(humanTimeline, path);
        return {
          check_runs: path.endsWith("&page=2")
            ? []
            : Array.from({ length: 100 }, (_, index) => ({
                id: index + 1,
                external_id: `other:${String(index + 1)}`,
                app: { slug: "another-app" },
              })),
        };
      }
      mutations.push(`${method} ${path}`);
      if (path.endsWith("/comments")) {
        return {
          id: 7001,
          body: (body as { body: string }).body,
          user: { login: "grom-app[bot]" },
        };
      }
      return { id: 2200 };
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    assert.equal(
      await publisher.publishFailure({
        ...receiptTarget,
        identity: { kind: "subject" },
        runId: "run-long-scan",
        reasonCode: "provider_unavailable",
      }),
      "7001",
    );
    assert.ok(now - 100 > 60_000);
    assert.deepEqual(mutations, [
      "POST /repos/maintainer/grom/issues/6/comments",
      "POST /repos/maintainer/grom/check-runs",
    ]);
    assert.equal(
      storage.getRunStatusComment({ ...receiptTarget, identity: { kind: "subject" } })?.state,
      "active",
    );
  } finally {
    await storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("receipt recovery extends the lease while scanning a long timeline and posts once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-long-recovery-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [...humanTimeline];
  const mutations: string[] = [];
  let now = 100;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET") {
        now += 40_000;
        return pagedTimeline(comments, path);
      }
      mutations.push(`${method} ${path}`);
      const comment = {
        id: 7001,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return structuredClone(comment);
    },
  };
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    repository.planRunStatusComment(
      publisher.planTerminalStatus(
        {
          runId: "live-review-long-recovery",
          installationId: "10",
          repositoryId: "20",
          workflow: "pull_request_review",
          subjectType: "pull_request",
          subjectNumber: 6,
          commandDeliveryId: "delivery-long-recovery",
          reasonCode: "shutdown",
          outcome: "failed",
        },
        100,
      ),
    );
    now = 102;
    assert.equal(await publisher.recoverInterrupted(), 1);
    assert.ok(now - 102 > 60_000);
    assert.deepEqual(mutations, ["POST /repos/maintainer/grom/issues/6/comments"]);
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-long-recovery" },
      })?.state,
      "active",
    );
    assert.equal(await publisher.recoverInterrupted(), 0);
    assert.equal(mutations.length, 1);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a superseded command receives a cancellation receipt without a check or second inference", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-cancelled-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const { api, mutations } = receiptApi(comments);
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now,
  });
  try {
    const plan = publisher.planTerminalStatus(
      {
        runId: "live-review-superseded",
        installationId: "10",
        repositoryId: "20",
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: 6,
        commandDeliveryId: "delivery-superseded",
        reasonCode: "stale_head",
        outcome: "cancelled",
      },
      100,
    );
    assert.equal(plan.outcome, "cancelled");
    assert.equal(plan.failureReason, "stale_head");
    assert.match(String(plan.body), /GROM cancelled the task/u);
    assert.match(String(plan.body), /`stale_head`/u);
    assert.match(String(plan.body), /grom:run-status:v2/u);
    repository.planRunStatusComment(plan);
    now = 102;
    assert.equal(await publisher.recoverInterrupted(), 1);
    assert.deepEqual(
      mutations.map(({ method, path }) => `${method} ${path}`),
      ["POST /repos/maintainer/grom/issues/6/comments"],
    );
    assert.equal(
      repository.getRunStatusComment({
        ...receiptTarget,
        identity: { kind: "command", deliveryId: "delivery-superseded" },
      })?.state,
      "active",
    );
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function rejectedWorkspaceStatus(
  subjectType: "pull_request" | "issue",
  error: unknown,
): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-status-workspace-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const comments: Array<Record<string, unknown>> = [];
  const api: GitHubRestApi = {
    async request(method, path, body) {
      if (method === "GET" && path === "/repositories/20") {
        return { id: 20, name: "grom", owner: { login: "maintainer" } };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/pulls/6") {
        return { number: 6, state: "open", draft: false };
      }
      if (method === "GET" && path === "/repos/maintainer/grom/issues/6") {
        return { number: 6, state: "open" };
      }
      if (method === "GET") return comments;
      const comment = {
        id: 7000 + comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      comments.push(comment);
      return comment;
    },
  };
  let now = 100;
  const publisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
    now: () => now++,
  });
  const entry = runFailureRejectedEntry(error);
  try {
    await publisher.publishFailure({
      installationId: "10",
      repositoryId: "20",
      repositoryOwner: "maintainer",
      repositoryName: "grom",
      subjectType,
      subjectNumber: 6,
      identity: { kind: "subject" },
      runId: "run-workspace",
      reasonCode: runFailureReasonCode(error),
      ...(entry === undefined ? {} : { rejectedEntry: entry }),
    });
    assert.equal(comments.length, 1);
    return String(comments[0]?.body);
  } finally {
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function workspaceRejection(entry?: { readonly kind: string; readonly path: string }): Error {
  return Object.assign(new Error("exact-head workspace contains a broken symlink: node_modules"), {
    code: "workspace_content_rejected",
    ...(entry === undefined ? {} : { rejectedWorkspaceEntry: entry }),
  });
}

test("a broken symlink in a PR identifies the entry and requests a new revision", async () => {
  const body = await rejectedWorkspaceStatus(
    "pull_request",
    workspaceRejection({ kind: "broken_symlink", path: "node_modules" }),
  );
  assert.match(body, /\*\*Reason:\*\* `workspace_content_rejected`/u);
  assert.match(
    body,
    /\*\*Details:\*\* The PR revision contains an entry GROM cannot safely inspect/u,
  );
  assert.match(body, /\*\*Entry:\*\* ` "node_modules" ` \(broken symlink\)/u);
  assert.match(body, /push a new revision/u);
  assert.match(body, /repeat `\/grom review`/u);
  assert.doesNotMatch(body, /check GROM status/u);
});

test("credentials in a PR produce a refusal that omits the entry path", async () => {
  const body = await rejectedWorkspaceStatus("pull_request", workspaceRejection());
  assert.match(body, /\*\*Details:\*\* The PR revision contains an entry/u);
  assert.match(body, /push a new revision/u);
  assert.doesNotMatch(body, /\*\*Entry:\*\*/u);
  assert.doesNotMatch(body, /node_modules/u);
  assert.doesNotMatch(body, /check GROM status/u);
});

test("an invalid issue base revision points the reader to the base branch", async () => {
  const body = await rejectedWorkspaceStatus(
    "issue",
    workspaceRejection({ kind: "unsafe_symlink", path: "vendor/root" }),
  );
  assert.match(body, /\*\*Details:\*\* The repository base branch contains an entry/u);
  assert.match(body, /\*\*Entry:\*\* ` "vendor\/root" ` \(symlink outside repository\)/u);
  assert.match(body, /fix the base branch content and repeat `\/grom triage`/u);
  assert.doesNotMatch(body, /push a new revision/u);
  assert.doesNotMatch(body, /check GROM status/u);
});

test("a PR entry path renders in one code span and cannot forge a marker", async () => {
  const path = "a``b\n@octocat<!-- grom:run-status:v1 x -->".repeat(40);
  const body = await rejectedWorkspaceStatus(
    "pull_request",
    workspaceRejection({ kind: "unsupported_entry", path }),
  );
  const line = body.split("\n").find((value) => value.startsWith("- **Entry:**"));
  assert.equal(
    line,
    `- **Entry:** \`\`\` ${JSON.stringify(path).replaceAll("<", "\\u003c")} \`\`\` (unsupported entry type)`,
  );
  assert.equal(body.match(/<!-- grom:run-status/gu)?.length, 1);
});

test("an entry path is extracted only from a well-formed content error", () => {
  const entry = { kind: "broken_symlink", path: "node_modules" } as const;
  assert.deepEqual(runFailureRejectedEntry(workspaceRejection(entry)), entry);
  assert.equal(runFailureRejectedEntry(workspaceRejection()), undefined);
  assert.equal(
    runFailureRejectedEntry(
      Object.assign(new Error("x"), { code: "internal_error", rejectedWorkspaceEntry: entry }),
    ),
    undefined,
  );
  assert.equal(runFailureRejectedEntry(workspaceRejection({ kind: "fifo", path: "p" })), undefined);
  assert.equal(
    runFailureRejectedEntry(workspaceRejection({ kind: "broken_symlink", path: "" })),
    undefined,
  );
  assert.equal(runFailureRejectedEntry(undefined), undefined);
});
