import assert from "node:assert/strict";
import test from "node:test";
import { matchAutomaticAdmissionFilter } from "./admission-filters.js";

test("automatic filter conditions are AND, values are OR, and manual review bypasses", () => {
  const filters = [
    {
      id: "generated",
      reason: "generated preview",
      titles: ["Preview *"],
      labels: ["generated", "preview"],
    },
  ];
  const metadata = {
    title: "Preview docs",
    headRef: "bot/docs",
    labels: ["preview"],
    authorType: "Bot",
    eventReason: "synchronize",
  };
  assert.deepEqual(matchAutomaticAdmissionFilter(filters, metadata, false), {
    filterId: "generated",
    reason: "generated preview",
  });
  assert.equal(
    matchAutomaticAdmissionFilter(filters, { ...metadata, labels: ["human"] }, false),
    null,
  );
  assert.equal(matchAutomaticAdmissionFilter(filters, metadata, true), null);
});
