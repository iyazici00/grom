import assert from "node:assert/strict";
import test from "node:test";
import {
  engineAdapterProtocolVersion,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  type EngineAdapterResult,
  type IssueSpecificationEngineRequest,
} from "./engines/contract.js";
import {
  renderIssueSpecificationV2,
  validateIssueSpecificationResult,
} from "./issue-specification-v2.js";

const output = {
  schema_version: "issue-specification.v2",
  state: "ready",
  goal: "Deliver the requested behavior.",
  non_goals: [],
  plan: ["Change the existing path."],
  acceptance: ["The focused regression passes."],
  validation: ["Run the focused regression."],
  risks: [],
  open_decisions: [],
  evidence_refs: ["src/example.ts"],
} as const;

const request: IssueSpecificationEngineRequest = {
  protocolVersion: engineAdapterProtocolVersion,
  workflow: "issue_specification",
  outputContractVersion: issueSpecificationContractVersion,
  outputSchemaId: issueSpecificationSchemaId,
  invocationId: "invocation-1",
  runId: "run-1",
  attemptId: "attempt-1",
  attemptNumber: 1,
  idempotencyKey: "specification-1",
  installationId: "1",
  repository: { id: "2", owner: "acme", name: "grom" },
  issueNumber: 3,
  baseSha: "a".repeat(40),
  policyHash: `sha256:${"b".repeat(64)}`,
  configurationHash: `sha256:${"c".repeat(64)}`,
  contextManifestDigest: `sha256:${"d".repeat(64)}`,
  contextManifest: {},
  prompt: { content: "specify", digest: `sha256:${"e".repeat(64)}` },
  snapshot: { kind: "read_only_checkout", path: "/tmp/snapshot" },
  requestedEngine: { adapterId: "codex", model: "gpt-5", credentialMode: "subscription" },
  budgets: {
    deadlineAtMs: 1,
    maxOutputBytes: 1024,
    maxWeightedTokens: 1000,
    maxCostMicrounits: 0,
  },
};

function result(overrides: Partial<EngineAdapterResult> = {}): EngineAdapterResult {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "issue_specification",
    outputContractVersion: issueSpecificationContractVersion,
    outputSchemaId: issueSpecificationSchemaId,
    engine: {
      adapterId: "codex",
      adapterVersion: "1",
      model: "gpt-5",
      credentialMode: "subscription",
      quotaVisibility: "unreadable",
    },
    usage: { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
    responseDigest: `sha256:${"f".repeat(64)}`,
    rawOutput: output,
    ...overrides,
  };
}

test("specification validation binds schema, adapter identity, and secrets", () => {
  assert.equal(
    validateIssueSpecificationResult({ request, result: result(), knownSecrets: [] }).ok,
    true,
  );
  assert.deepEqual(
    validateIssueSpecificationResult({
      request,
      result: result({ workflow: "issue_triage" }),
      knownSecrets: [],
    }),
    { ok: false, stage: "identity" },
  );
  assert.deepEqual(
    validateIssueSpecificationResult({
      request,
      result: result({ rawOutput: { ...output, goal: "controller-secret-value" } }),
      knownSecrets: ["controller-secret-value"],
    }),
    { ok: false, stage: "secrets" },
  );
});

test("Specification publication includes the shared web trace spoiler", () => {
  const validated = validateIssueSpecificationResult({
    request,
    result: result(),
    knownSecrets: [],
  });
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  const rendered = renderIssueSpecificationV2({
    specification: validated.value,
    language: "ru",
    issueNumber: 3,
    revision: 1,
    baseSha: request.baseSha,
    toolTrace: [
      {
        ordinal: 0,
        callId: "web-open",
        tool: "web_open",
        argumentsDigest: `sha256:${"a".repeat(64)}`,
        responseDigest: `sha256:${"b".repeat(64)}`,
        success: true,
        observation: {
          evidenceId: "tool:web-open",
          contentDigest: `sha256:${"c".repeat(64)}`,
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
  assert.match(rendered.body, /<summary>Внешние источники<\/summary>/u);
  assert.match(rendered.body, /\[Official docs\]\(https:\/\/example\.com\/docs\)/u);
});
