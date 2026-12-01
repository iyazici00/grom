import assert from "node:assert/strict";
import test from "node:test";
import { claudeAuthenticated } from "./claude-auth-status.js";

const subscription = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "max",
};

const gateway = { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" };

test("subscription credentials require a nonempty subscription type", () => {
  assert.equal(claudeAuthenticated(0, subscription, false), true);
  assert.equal(claudeAuthenticated(0, { ...subscription, subscriptionType: "" }, false), false);
  assert.equal(claudeAuthenticated(1, subscription, false), false);
});

test("gateway authentication accepts a first-party token without a subscription type", () => {
  assert.equal(claudeAuthenticated(0, gateway, true), true);
  assert.equal(claudeAuthenticated(0, { ...gateway, apiProvider: "bedrock" }, true), false);
  assert.equal(claudeAuthenticated(0, { ...gateway, loggedIn: false }, true), false);
});

test("each authentication mode rejects credentials for the other mode", () => {
  assert.equal(claudeAuthenticated(0, gateway, false), false);
  assert.equal(claudeAuthenticated(0, subscription, true), false);
});
