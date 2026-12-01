import assert from "node:assert/strict";
import test from "node:test";
import { renderIssueAnalysis, restoreIssueAnalysis } from "./issue-analysis.js";

test("Issue analysis publication includes the shared web trace spoiler", () => {
  const analysis = restoreIssueAnalysis({
    value: {
      schema_version: "issue-analysis.v1",
      disposition: "no_action",
      title: "Current behavior is sufficient",
      summary: "The official contract confirms the existing behavior.",
      direction: [],
      evidence_refs: ["tool:web-open"],
      unknowns: [],
      metadata: { labels: [] },
    },
    identity: {
      installationId: "1",
      repositoryId: "2",
      issueNumber: 3,
      runId: "run-1",
      baseSha: "a".repeat(40),
      policyHash: `sha256:${"b".repeat(64)}`,
      configurationHash: `sha256:${"c".repeat(64)}`,
    },
    knownSecrets: [],
  });
  const rendered = renderIssueAnalysis(analysis, {
    language: "en",
    revisionDigest: `sha256:${"d".repeat(64)}`,
    toolTrace: [
      {
        ordinal: 0,
        callId: "web-open",
        tool: "web_open",
        argumentsDigest: `sha256:${"e".repeat(64)}`,
        responseDigest: `sha256:${"f".repeat(64)}`,
        success: true,
        observation: {
          evidenceId: "tool:web-open",
          contentDigest: `sha256:${"1".repeat(64)}`,
          retrievedAtMs: 1,
          web: {
            kind: "open",
            url: "https://example.com/docs",
            finalUrl: "https://example.com/docs",
            title: "Official docs",
          },
        },
      },
    ],
  });
  assert.match(rendered.body, /<summary>External sources<\/summary>/u);
  assert.match(rendered.body, /used as evidence `tool:web-open`/u);
});
