import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  digestJson,
  engineAdapterProtocolVersion,
  type JsonValue,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import { FixtureReviewEngine } from "./engines/fixture-engine.js";
import type { GitHubPublicationTransport, PublicationAuthority } from "./publication.js";
import { FakeGitHubPublicationTransport } from "./publication.test-helper.js";
import { executeReviewDelivery } from "./review-delivery.js";
import { createReviewPolicy, type ResolvedReviewPolicy } from "./review-policy.js";
import type { TrustedDiffIndex } from "./review-validation.js";
import type { CoordinatorRepository } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

interface FixtureManifest {
  run_id: string;
  installation_id: string;
  repository: { id: string; owner: string; name: string };
  target: { number: number };
  revision: { base_sha: string; head_sha: string; merge_base_sha: string };
  policy: {
    authoritative_base_sha: string;
    policy_hash: string;
    configuration_hash: string;
  };
  change_inventory: { source_id: string; count: number; content_digest: string };
  sources: Array<{ id: string; kind: string; content_digest: string }>;
}

interface FixtureReviewFlowOptions {
  readonly databasePath: string;
  readonly repeat: number;
  readonly outputLanguage: "en" | "ru";
}

interface FixtureReviewFlowResult {
  readonly version: "fixture-review-flow.v1";
  readonly databasePath: string;
  readonly headSha: string;
  readonly runs: readonly { readonly runId: string; readonly verdict: string }[];
  readonly activeRemoteArtifacts: readonly {
    readonly remoteArtifactId: string;
    readonly kind: "review" | "check_run";
  }[];
  readonly duplicateFree: true;
}

interface FixtureReviewTarget {
  readonly installationId: string;
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly pullRequestNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
}

const installationId = "10001";
const repository = { id: "20002", owner: "acme", name: "service" } as const;
const pullRequestNumber = 42;
const baseSha = "a".repeat(40);
const mergeBaseSha = "c".repeat(40);
const fullDiffDigest = `sha256:${"7".repeat(64)}`;
const fixtureInventory = [
  { path: "src/publisher.ts", status: "modified", additions: 1, deletions: 0 },
] as const;
const fixtureInventoryDigest = digestJson(fixtureInventory);

function fixtureManifest(
  runId: string,
  target: FixtureReviewTarget,
  policy: ResolvedReviewPolicy,
): JsonValue {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../fixtures/context-manifest.v4/valid/pull-request.json", import.meta.url),
      "utf8",
    ),
  ) as FixtureManifest;
  manifest.run_id = runId;
  manifest.installation_id = target.installationId;
  manifest.repository = { ...target.repository };
  manifest.target.number = target.pullRequestNumber;
  manifest.revision.base_sha = target.baseSha;
  manifest.revision.head_sha = target.headSha;
  manifest.revision.merge_base_sha = target.mergeBaseSha;
  manifest.policy.authoritative_base_sha = target.baseSha;
  manifest.policy.policy_hash = policy.policyHash;
  manifest.policy.configuration_hash = policy.configurationHash;
  manifest.change_inventory.count = 1;
  manifest.change_inventory.content_digest = fixtureInventoryDigest;
  const diffSource = manifest.sources.find(({ id }) => id === "source-diff");
  const inventorySource = manifest.sources.find(({ id }) => id === "source-inventory");
  if (diffSource === undefined || inventorySource === undefined) {
    throw new Error("fixture manifest lacks review sources");
  }
  diffSource.content_digest = fullDiffDigest;
  inventorySource.content_digest = fixtureInventoryDigest;
  return manifest as unknown as JsonValue;
}

function requestFor(
  runId: string,
  attemptId: string,
  target: FixtureReviewTarget,
  policy: ResolvedReviewPolicy,
  contextManifest: JsonValue,
  now: number,
  promptContent = "Review the exact fixture head.",
): ReviewEngineRequest {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: `${runId}:invocation`,
    runId,
    attemptId,
    attemptNumber: 1,
    idempotencyKey: `review:${target.installationId}:${target.repository.id}:${String(target.pullRequestNumber)}:${target.headSha}:${runId}`,
    installationId: target.installationId,
    repository: target.repository,
    pullRequestNumber: target.pullRequestNumber,
    baseSha: target.baseSha,
    headSha: target.headSha,
    mergeBaseSha: target.mergeBaseSha,
    policyHash: policy.policyHash,
    configurationHash: policy.configurationHash,
    contextManifestDigest: digestJson(contextManifest),
    contextManifest,
    prompt: { content: promptContent, digest: digestJson(promptContent) },
    snapshot: {
      kind: "read_only_checkout",
      path: `/fixture/read-only/${runId}`,
      reviewArtifacts: {
        path: `/fixture/controller/${runId}.diff`,
        digest: fullDiffDigest,
        byteLength: 0,
        inventory: fixtureInventory.map((file) => ({ ...file })),
        inventoryDigest: fixtureInventoryDigest,
        sections: [{ path: "src/publisher.ts", start: 0, end: 0 }],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "fixture",
      model: "deterministic-fixture",
      credentialMode: "none",
    },
    budgets: {
      deadlineAtMs: now + 60_000,
      maxOutputBytes: 100_000,
      maxWeightedTokens: 10_000,
      maxCostMicrounits: 1_000_000,
    },
  };
}

const fixtureDiff: TrustedDiffIndex = {
  changedFiles: ["src/publisher.ts"],
  materialFiles: ["src/publisher.ts"],
  anchors: [],
  snapshotFiles: [{ path: "src/publisher.ts", lineCount: 200 }],
  fullDiffDigest,
};

function fixtureAuthority(
  target: FixtureReviewTarget,
  policy: ResolvedReviewPolicy,
): PublicationAuthority {
  return {
    async observe() {
      return {
        installationId: target.installationId,
        repositoryId: target.repository.id,
        subjectNumber: target.pullRequestNumber,
        baseSha: target.baseSha,
        headSha: target.headSha,
        mergeBaseSha: target.mergeBaseSha,
        policyHash: policy.policyHash,
        configurationHash: policy.configurationHash,
        targetEligible: true,
        canDismissOwnReview: true,
      };
    },
  };
}

export interface FixtureReviewDeliveryPlan {
  readonly target: FixtureReviewTarget;
  readonly policy: ResolvedReviewPolicy;
  readonly request: ReviewEngineRequest;
  readonly diff: TrustedDiffIndex;
  readonly authority: PublicationAuthority;
}

export function planFixtureReviewDelivery(input: {
  readonly runId: string;
  readonly headSha: string;
  readonly nowMs: number;
  readonly promptContent: string;
}): FixtureReviewDeliveryPlan {
  const policy = createReviewPolicy(digestJson({ fixture: "configuration.v1" }));
  const target: FixtureReviewTarget = {
    installationId,
    repository,
    pullRequestNumber,
    baseSha,
    headSha: input.headSha,
    mergeBaseSha,
  };
  const contextManifest = fixtureManifest(input.runId, target, policy);
  return {
    target,
    policy,
    request: requestFor(
      input.runId,
      `${input.runId}:attempt:1`,
      target,
      policy,
      contextManifest,
      input.nowMs,
      input.promptContent,
    ),
    diff: fixtureDiff,
    authority: fixtureAuthority(target, policy),
  };
}

export const fixtureEngineIdentity = Object.freeze({
  adapterId: "fixture",
  adapterVersion: "1.0.0",
  model: "deterministic-fixture",
  credentialMode: "none",
  quotaVisibility: "not_applicable",
} as const);

export const fixtureEvidenceId = "tool:call-1";

function fixtureReviewEvidence(request: ReviewEngineRequest): Record<string, unknown> {
  return {
    provenance_class: "repository_observation",
    claim: "The publisher writes the outbox row before the remote call.",
    source: `repo:${request.headSha}:src/publisher.ts`,
    content_digest: digestJson({ evidence: fixtureEvidenceId }),
  };
}

export function fixtureReviewFinding(
  request: ReviewEngineRequest,
  title: string,
): Record<string, unknown> {
  return {
    severity: "high",
    actionability: "required",
    category: "correctness",
    title,
    body: `${title}. The outbox row survives the crash while the remote call does not.`,
    suggestion: "Commit the outbox row inside the same transaction.",
    location: { type: "file", path: "src/publisher.ts", line: 12 },
    confidence: 0.9,
    evidence: [fixtureReviewEvidence(request)],
  };
}

export function fixtureReviewOutput(
  request: ReviewEngineRequest,
  findings: readonly Record<string, unknown>[],
): Record<string, unknown> {
  return {
    schema_version: reviewContractVersion,
    installation_id: request.installationId,
    repository: { ...request.repository },
    pull_request: { number: request.pullRequestNumber },
    run_id: request.runId,
    merge_base_sha: request.mergeBaseSha,
    base_sha: request.baseSha,
    head_sha: request.headSha,
    policy_hash: request.policyHash,
    configuration_hash: request.configurationHash,
    engine: {
      adapter: fixtureEngineIdentity.adapterId,
      adapter_version: fixtureEngineIdentity.adapterVersion,
      model: fixtureEngineIdentity.model,
      credential_mode: fixtureEngineIdentity.credentialMode,
    },
    conclusion: "CHANGES_REQUIRED",
    overview: {
      purpose: "Publish the review result exactly once.",
      changes: ["Reorder the outbox write and the remote call."],
      files: [{ path: "src/publisher.ts", role: "Publishes the reviewed result." }],
    },
    summary: "The publisher can lose the outbox row on a crash.",
    risk: "high",
    coverage: {
      status: "complete",
      context_manifest_digest: request.contextManifestDigest,
      inventory_digest: request.snapshot.reviewArtifacts.inventoryDigest,
      reviewed: { count: 1, digest: digestJson(["src/publisher.ts"]) },
      omitted: { count: 0, digest: digestJson([]) },
    },
    checks: [],
    unverified_assumptions: [],
    human_review_needs: [],
    findings,
  };
}

async function executeFixtureReviewDelivery(options: {
  readonly repositoryStore: CoordinatorRepository;
  readonly deliveryId: string;
  readonly runId: string;
  readonly target: FixtureReviewTarget;
  readonly policy: ResolvedReviewPolicy;
  readonly authority: PublicationAuthority;
  readonly transport: GitHubPublicationTransport;
  readonly now: () => number;
  readonly outputLanguage: "en" | "ru";
}): Promise<{ readonly runId: string; readonly verdict: string }> {
  const { runId, target, policy, now } = options;
  const contextManifest = fixtureManifest(runId, target, policy);
  const request = requestFor(runId, `${runId}:attempt:1`, target, policy, contextManifest, now());
  const result = await executeReviewDelivery({
    ...options,
    request,
    diff: fixtureDiff,
    engine: new FixtureReviewEngine(),
    knownSecrets: [],
    effectiveOutputLanguage: options.outputLanguage,
    presentation: {
      language: options.outputLanguage,
      visualStyle: "restrained",
      openedDocuments: [],
      linkedIssue: null,
    },
  });
  return { runId: result.runId, verdict: result.verdict };
}

export async function runFixtureReviewFlow(
  options: FixtureReviewFlowOptions,
): Promise<FixtureReviewFlowResult> {
  if (!Number.isSafeInteger(options.repeat) || options.repeat < 1 || options.repeat > 10) {
    throw new Error("fixture repeat must be an integer from 1 to 10");
  }
  const databasePath = resolve(options.databasePath);
  const repositoryStore = await openCoordinatorRepository(databasePath);
  const transport = new FakeGitHubPublicationTransport();
  const policy = createReviewPolicy(digestJson({ fixture: "configuration.v1" }));
  const session = randomUUID().replaceAll("-", "");
  const headSha = `${session}${session}`.slice(0, 40);
  const target: FixtureReviewTarget = {
    installationId,
    repository,
    pullRequestNumber,
    baseSha,
    headSha,
    mergeBaseSha,
  };
  const authority = fixtureAuthority(target, policy);
  const runs: Array<{ runId: string; verdict: string }> = [];
  let clock = Date.now();
  const now = (): number => {
    clock += 1;
    return clock;
  };

  try {
    for (let iteration = 1; iteration <= options.repeat; iteration += 1) {
      const runId = `fixture-run-${session}-${String(iteration)}`;
      const deliveryId = `${runId}:delivery`;
      const payload = { fixture: true, iteration, headSha } as const;
      const receipt = repositoryStore.recordDelivery({
        id: deliveryId,
        githubDeliveryId: `fixture-delivery-${session}-${String(iteration)}`,
        installationId,
        repositoryId: repository.id,
        eventName: "pull_request",
        action: "synchronize",
        subjectNumber: pullRequestNumber,
        payload,
        payloadDigest: digestJson(payload),
        receivedAtMs: now(),
      });
      if (receipt.disposition !== "pending") {
        throw new Error("fresh fixture delivery was classified as a duplicate");
      }
      runs.push(
        await executeFixtureReviewDelivery({
          repositoryStore,
          deliveryId,
          runId,
          target,
          policy,
          authority,
          transport,
          now,
          outputLanguage: options.outputLanguage,
        }),
      );
    }

    const active = transport
      .snapshot()
      .filter(({ owner, state }) => owner === "grom" && state === "active");
    if (active.length !== 2 || new Set(active.map(({ kind }) => kind)).size !== 2) {
      throw new Error("fixture publication created a duplicate canonical artifact");
    }
    return {
      version: "fixture-review-flow.v1",
      databasePath,
      headSha,
      runs,
      activeRemoteArtifacts: active.map(({ remoteArtifactId, kind }) => ({
        remoteArtifactId,
        kind,
      })),
      duplicateFree: true,
    };
  } finally {
    await repositoryStore.close();
  }
}
