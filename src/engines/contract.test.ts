import assert from "node:assert/strict";
import { test } from "node:test";
import { billedInputTokens, cacheHitRatio } from "./contract.js";

test("the cache hit ratio uses the provider-specific denominator", () => {
  assert.equal(cacheHitRatio("codex", 50, 25, 5), 25 / 75);
  assert.equal(cacheHitRatio("claude", 50, 25, 5), 25 / 80);
});

test("the cache hit ratio is absent when input usage is unmeasured", () => {
  assert.equal(cacheHitRatio("claude", undefined, 25, 5), null);
  assert.equal(cacheHitRatio("claude", 50, undefined, 5), null);
  assert.equal(cacheHitRatio("codex", 0, 0, 0), null);
});

test("only Claude includes cache writes in billed input", () => {
  assert.equal(billedInputTokens("claude", 100, 40), 140);
  assert.equal(billedInputTokens("codex", 100, 40), 100);
  assert.equal(billedInputTokens("claude", 100, undefined), 100);
});
