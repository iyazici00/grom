import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import { createGitHubAppJwt, GitHubInstallationTokenProvider } from "./github-app.js";

function decodeSegment(value: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
}

test("GitHub App JWT is short-lived, RS256-signed, and bound to the configured App", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const jwt = createGitHubAppJwt({ appId: "4000001", privateKey, nowMs });
  const segments = jwt.split(".");
  assert.equal(segments.length, 3);
  const [encodedHeader = "", encodedPayload = "", signature = ""] = segments;
  assert.deepEqual(decodeSegment(encodedHeader), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(decodeSegment(encodedPayload), {
    iat: Math.floor(nowMs / 1000) - 60,
    exp: Math.floor(nowMs / 1000) + 540,
    iss: "4000001",
  });
  assert.equal(
    verify(
      "RSA-SHA256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
    true,
  );
});

test("installation token is fetched once and reused before its refresh boundary", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const calls: Array<{ url: string; authorization: string }> = [];
  const provider = new GitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    nowMs: () => nowMs,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get("authorization") ?? "",
      });
      return new Response(
        JSON.stringify({
          token: "installation-token",
          expires_at: new Date(nowMs + 60 * 60_000).toISOString(),
          permissions: { issues: "write", organization_projects: "write" },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.deepEqual((await provider.getToken()).permissions, {
    issues: "write",
    organization_projects: "write",
  });
  assert.equal((await provider.getToken()).token, "installation-token");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://api.github.com/app/installations/100000001/access_tokens");
  assert.match(calls[0]?.authorization ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/);
});

test("installation authentication fails closed on a rejected or malformed response", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const common = {
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    nowMs: () => Date.UTC(2026, 7, 1, 12, 0, 0),
  } as const;
  const rejected = new GitHubInstallationTokenProvider({
    ...common,
    fetch: async () => new Response("denied", { status: 401 }),
  });
  await assert.rejects(rejected.getToken(), /GitHub installation authentication failed: 401/);

  const malformed = new GitHubInstallationTokenProvider({
    ...common,
    fetch: async () => new Response(JSON.stringify({ token: "", expires_at: "invalid" })),
  });
  await assert.rejects(malformed.getToken(), /invalid installation token response/);
});

test("installation token can be downscoped to exact repositories and permissions", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  let requestBody: unknown;
  const provider = new GitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    repositoryIds: ["200000001"],
    permissions: {
      metadata: "read",
      contents: "read",
      issues: "write",
      pull_requests: "write",
      checks: "write",
    },
    nowMs: () => nowMs,
    fetch: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          token: "scoped-token",
          expires_at: new Date(nowMs + 60 * 60_000).toISOString(),
          permissions: { contents: "read" },
        }),
        { status: 201 },
      );
    },
  });
  await provider.getToken();
  assert.deepEqual(requestBody, {
    repository_ids: [200000001],
    permissions: {
      metadata: "read",
      contents: "read",
      issues: "write",
      pull_requests: "write",
      checks: "write",
    },
  });
});
