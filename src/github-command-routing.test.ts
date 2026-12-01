import assert from "node:assert/strict";
import test from "node:test";
import {
  authorizeReviewCommand,
  parseGromCommand,
  verifyConfiguredActorIdentity,
} from "./github-command-routing.js";
import { GitHubRestError } from "./github-publication.js";
import type { GitHubRestApi } from "./github-publication.js";

test("command parser accepts only exact review and triage commands", () => {
  assert.equal(parseGromCommand("/grom review"), "review");
  assert.equal(parseGromCommand("/grom triage"), "triage");
  assert.equal(parseGromCommand("/grom triage\n"), "unrecognized");
  assert.equal(parseGromCommand("/grom review\n"), "unrecognized");
  assert.equal(parseGromCommand("please /grom review"), "unrecognized");
  assert.equal(parseGromCommand("/grom finding finding-1 accept"), "unrecognized");
  assert.equal(parseGromCommand("/grom spec approve 12"), "unrecognized");
});

test("review command authorization accepts write, maintain, and admin only", async () => {
  for (const [permission, allowed] of [
    ["read", false],
    ["triage", false],
    ["write", true],
    ["maintain", true],
    ["admin", true],
  ] as const) {
    const paths: string[] = [];
    const api: GitHubRestApi = {
      async request(_method, path) {
        paths.push(path);
        return path.startsWith("/repositories/")
          ? { id: 20002, owner: { login: "acme" }, name: "grom" }
          : { permission, user: { id: 30003, login: "maintainer" } };
      },
    };
    assert.deepEqual(
      await authorizeReviewCommand(api, {
        repositoryId: "20002",
        actorId: "30003",
        actorLogin: "maintainer",
      }),
      { allowed, permission },
    );
    assert.deepEqual(paths, [
      "/repositories/20002",
      "/repos/acme/grom/collaborators/maintainer/permission",
    ]);
  }
});

test("review command authorization fails closed when immutable actor identity changed", async () => {
  const api: GitHubRestApi = {
    async request(_method, path) {
      return path.startsWith("/repositories/")
        ? { id: 20002, owner: { login: "acme" }, name: "grom" }
        : { permission: "admin", user: { id: 99999, login: "maintainer" } };
    },
  };
  assert.deepEqual(
    await authorizeReviewCommand(api, {
      repositoryId: "20002",
      actorId: "30003",
      actorLogin: "maintainer",
    }),
    { allowed: false, permission: "actor_identity_changed" },
  );
});

test("a deleted configured actor is denied instead of blocking the queue forever", async () => {
  const api: GitHubRestApi = {
    async request() {
      throw new GitHubRestError(404);
    },
  };
  const outcome = await verifyConfiguredActorIdentity(api, {
    actorId: "123456",
    actorLogin: "automation[bot]",
    configuredActorId: "123456",
  });
  assert.deepEqual(outcome, {
    allowed: false,
    permission: "configured_actor_identity_changed",
  });
});

test("an access failure still throws so the delivery is retried", async () => {
  // A 401 or 403 describes authentication or access. Treating either as an identity change would
  // discard a valid command.
  for (const status of [401, 403, 429, 503]) {
    const api: GitHubRestApi = {
      async request() {
        throw new GitHubRestError(status);
      },
    };
    await assert.rejects(
      verifyConfiguredActorIdentity(api, {
        actorId: "123456",
        actorLogin: "automation[bot]",
        configuredActorId: "123456",
      }),
      new RegExp(String(status)),
    );
  }
});

test("a gone configured actor is denied like a deleted one", async () => {
  const api: GitHubRestApi = {
    async request() {
      throw new GitHubRestError(410);
    },
  };
  const outcome = await verifyConfiguredActorIdentity(api, {
    actorId: "123456",
    actorLogin: "automation[bot]",
    configuredActorId: "123456",
  });
  assert.equal(outcome.allowed, false);
});
