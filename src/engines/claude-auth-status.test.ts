import assert from "node:assert/strict";
import test from "node:test";
import {
  type ClaudeAuthMode,
  claudeAuthenticated,
  parseClaudeAuthMode,
} from "./claude-auth-status.js";

const statuses: Readonly<Record<ClaudeAuthMode, Record<string, unknown>>> = {
  subscription: {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    subscriptionType: "max",
  },
  gateway: { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" },
  api_key: {
    loggedIn: true,
    authMethod: "api_key",
    apiProvider: "firstParty",
    apiKeySource: "ANTHROPIC_API_KEY",
  },
};

const modes = Object.keys(statuses) as ClaudeAuthMode[];

test("subscription credentials require a nonempty subscription type", () => {
  assert.equal(claudeAuthenticated(0, statuses.subscription, "subscription"), true);
  assert.equal(
    claudeAuthenticated(0, { ...statuses.subscription, subscriptionType: "" }, "subscription"),
    false,
  );
  assert.equal(claudeAuthenticated(1, statuses.subscription, "subscription"), false);
});

test("gateway authentication accepts a first-party token without a subscription type", () => {
  assert.equal(claudeAuthenticated(0, statuses.gateway, "gateway"), true);
  assert.equal(
    claudeAuthenticated(0, { ...statuses.gateway, apiProvider: "bedrock" }, "gateway"),
    false,
  );
  assert.equal(claudeAuthenticated(0, { ...statuses.gateway, loggedIn: false }, "gateway"), false);
});

test("API-key authentication accepts only a first-party key read from ANTHROPIC_API_KEY", () => {
  assert.equal(claudeAuthenticated(0, statuses.api_key, "api_key"), true);
  assert.equal(claudeAuthenticated(1, statuses.api_key, "api_key"), false);
  assert.equal(
    claudeAuthenticated(0, { ...statuses.api_key, apiKeySource: "apiKeyHelper" }, "api_key"),
    false,
  );
  assert.equal(
    claudeAuthenticated(0, { ...statuses.api_key, apiKeySource: undefined }, "api_key"),
    false,
  );
  assert.equal(
    claudeAuthenticated(0, { ...statuses.api_key, apiProvider: "vertex" }, "api_key"),
    false,
  );
  assert.equal(claudeAuthenticated(0, { ...statuses.api_key, loggedIn: false }, "api_key"), false);
});

test("each authentication mode rejects the status of every other mode", () => {
  for (const expected of modes) {
    for (const reported of modes) {
      assert.equal(
        claudeAuthenticated(0, statuses[reported], expected),
        expected === reported,
        `${expected} accepting ${reported}`,
      );
    }
  }
});

test("the probe accepts only the three named modes", () => {
  for (const mode of modes) assert.equal(parseClaudeAuthMode(mode), mode);
  for (const value of [undefined, "", "API_KEY", "oauth", "subscription "]) {
    assert.equal(parseClaudeAuthMode(value), undefined);
  }
});
