import { readFileSync } from "node:fs";
import Ajv2020Module from "ajv/dist/2020.js";
import {
  digestJson,
  type EngineAdapterResult,
  type JsonValue,
  type TriageEngineRequest,
} from "./engines/contract.js";
import type { ProjectSizeResult } from "./project-size.js";
import { renderWebSourcesSpoiler } from "./presentation.js";

type IssueDisposition =
  | "ready_for_specification"
  | "needs_clarification"
  | "needs_human"
  | "needs_decomposition"
  | "duplicate"
  | "no_action";

interface IssueAnalysisV1 {
  readonly schema_version: "issue-analysis.v1";
  readonly disposition: IssueDisposition;
  readonly title: string;
  readonly summary: string;
  readonly direction: readonly string[];
  readonly evidence_refs: readonly string[];
  readonly unknowns: readonly string[];
  readonly metadata: { readonly labels: readonly string[]; readonly size?: string | null };
}

export const duplicateDecision =
  "A bounded title match may be a duplicate; a human must confirm canonical issue identity.";

export interface ValidatedIssueAnalysis {
  readonly value: IssueAnalysisV1;
  readonly identity: IssueAnalysisCommentPlan["identity"];
}

export interface IssueAnalysisCommentPlan {
  readonly version: "issue-analysis-comment-plan.v1";
  readonly identity: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly runId: string;
    readonly baseSha: string;
    readonly policyHash: string;
    readonly configurationHash: string;
  };
  readonly outcome: IssueDisposition;
  readonly body: string;
  readonly payloadDigest: string;
}

const schema = JSON.parse(
  readFileSync(new URL("../schemas/issue-analysis.v1.schema.json", import.meta.url), "utf8"),
);
const validateSchema = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(schema);
const validated = new WeakSet<object>();
const rendered = new WeakSet<object>();

function freeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) freeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

export function isValidatedIssueAnalysis(value: unknown): value is ValidatedIssueAnalysis {
  return value !== null && typeof value === "object" && validated.has(value);
}

export function isIssueAnalysisCommentPlan(value: unknown): value is IssueAnalysisCommentPlan {
  return value !== null && typeof value === "object" && rendered.has(value);
}

export function restoreIssueAnalysis(input: {
  readonly value: unknown;
  readonly identity: ValidatedIssueAnalysis["identity"];
  readonly knownSecrets: readonly string[];
}): ValidatedIssueAnalysis {
  const serialized = JSON.stringify(input.value);
  if (
    !validateSchema(input.value) ||
    input.knownSecrets.some((secret) => secret.length >= 8 && serialized.includes(secret))
  ) {
    throw new Error("persisted issue analysis is invalid");
  }
  const capability = freeze({
    value: structuredClone(input.value) as IssueAnalysisV1,
    identity: structuredClone(input.identity),
  });
  validated.add(capability);
  return capability;
}

export function validateIssueAnalysisResult(input: {
  readonly request: TriageEngineRequest;
  readonly result: EngineAdapterResult;
  readonly knownSecrets: readonly string[];
}):
  | { readonly ok: true; readonly value: ValidatedIssueAnalysis }
  | { readonly ok: false; readonly stage: "schema" | "identity" | "secret" } {
  const serialized = JSON.stringify(input.result.rawOutput);
  if (input.knownSecrets.some((secret) => secret.length >= 8 && serialized.includes(secret))) {
    return freeze({ ok: false, stage: "secret" });
  }
  if (!validateSchema(input.result.rawOutput)) return freeze({ ok: false, stage: "schema" });
  const value = input.result.rawOutput as IssueAnalysisV1;
  if (
    input.result.workflow !== "issue_triage" ||
    input.result.outputContractVersion !== input.request.outputContractVersion ||
    input.result.outputSchemaId !== input.request.outputSchemaId ||
    input.result.engine.adapterId !== input.request.requestedEngine.adapterId ||
    input.result.engine.model !== input.request.requestedEngine.model ||
    input.result.engine.credentialMode !== input.request.requestedEngine.credentialMode
  ) {
    return freeze({ ok: false, stage: "identity" });
  }
  const capability = freeze({
    value: structuredClone(value),
    identity: {
      installationId: input.request.installationId,
      repositoryId: input.request.repository.id,
      issueNumber: input.request.issueNumber,
      runId: input.request.runId,
      baseSha: input.request.baseSha,
      policyHash: input.request.policyHash,
      configurationHash: input.request.configurationHash,
    },
  });
  validated.add(capability);
  return freeze({ ok: true, value: capability });
}

function escapeMarkdown(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b");
}

function list(title: string, values: readonly string[]): string[] {
  return values.length === 0
    ? []
    : [`## ${title}`, ...values.map((value) => `- ${escapeMarkdown(value)}`), ""];
}

export function renderIssueAnalysis(
  analysis: ValidatedIssueAnalysis,
  input: {
    readonly language: "en" | "ru";
    readonly openedDocuments?: readonly string[];
    readonly coordinatorDecision?: string;
    readonly revisionDigest: string;
    readonly sizeResult?: ProjectSizeResult;
    readonly toolTrace?: readonly JsonValue[];
  },
): IssueAnalysisCommentPlan {
  if (!isValidatedIssueAnalysis(analysis)) throw new Error("validated issue analysis is required");
  const value = analysis.value;
  const ru = input.language === "ru";
  const labels = value.metadata.labels.map((label) => `\`${escapeMarkdown(label)}\``).join(", ");
  const size = value.metadata.size;
  const metadata = [
    ...(labels.length === 0 ? [] : [`${ru ? "Labels" : "Labels"}: ${labels}`]),
    ...(typeof size !== "string"
      ? []
      : [
          `${ru ? "Size" : "Size"}: \`${escapeMarkdown(size)}\` (${escapeMarkdown(input.sizeResult?.status ?? "recommendation")})`,
        ]),
  ];
  const details = [
    ...list(ru ? "Evidence" : "Evidence", value.evidence_refs),
    ...list(ru ? "Непроверенное" : "Unknowns", value.unknowns),
    ...list(ru ? "Прочитано" : "Read", input.openedDocuments ?? []),
  ];
  const marker = `<!-- grom:issue-analysis:v1 installation=${analysis.identity.installationId} repository=${analysis.identity.repositoryId} issue=${String(analysis.identity.issueNumber)} revision=${input.revisionDigest} -->`;
  const webSources = renderWebSourcesSpoiler({
    toolTrace: input.toolTrace ?? [],
    language: input.language,
    evidenceRefs: value.evidence_refs,
  });
  const body = [
    `# ${escapeMarkdown(value.title)}`,
    "",
    `**${ru ? "Результат" : "Disposition"}:** \`${value.disposition}\``,
    "",
    escapeMarkdown(value.summary),
    "",
    ...(input.coordinatorDecision === undefined
      ? []
      : [`> ${escapeMarkdown(input.coordinatorDecision)}`, ""]),
    ...list(ru ? "Направление" : "Direction", value.direction),
    ...list(ru ? "Metadata" : "Metadata", metadata),
    ...(details.length === 0
      ? []
      : [
          "<details>",
          `<summary>${ru ? "Основания" : "Evidence and gaps"}</summary>`,
          "",
          ...details,
          "</details>",
          "",
        ]),
    ...(webSources === undefined ? [] : [webSources, ""]),
    marker,
  ].join("\n");
  const plan = freeze({
    version: "issue-analysis-comment-plan.v1" as const,
    identity: analysis.identity,
    outcome: value.disposition,
    body,
    payloadDigest: digestJson({ outcome: value.disposition, body }),
  });
  rendered.add(plan);
  return plan;
}
