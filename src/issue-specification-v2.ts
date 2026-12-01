import { readFileSync } from "node:fs";
import Ajv2020Module from "ajv/dist/2020.js";
import {
  digestJson,
  type EngineAdapterResult,
  type IssueSpecificationEngineRequest,
  type JsonValue,
} from "./engines/contract.js";
import type { ProjectSizeResult } from "./project-size.js";
import { renderWebSourcesSpoiler } from "./presentation.js";

interface IssueSpecificationV2 {
  readonly schema_version: "issue-specification.v2";
  readonly state: "ready" | "needs_human";
  readonly goal: string;
  readonly non_goals: readonly string[];
  readonly plan: readonly string[];
  readonly acceptance: readonly string[];
  readonly validation: readonly string[];
  readonly risks: readonly string[];
  readonly open_decisions: readonly string[];
  readonly evidence_refs: readonly string[];
}

interface ValidatedIssueSpecificationV2 {
  readonly value: IssueSpecificationV2;
  readonly digest: string;
}

const schema = JSON.parse(
  readFileSync(new URL("../schemas/issue-specification.v2.schema.json", import.meta.url), "utf8"),
);
const validate = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(schema);

function validateIssueSpecificationV2(value: unknown): ValidatedIssueSpecificationV2 {
  if (!validate(value))
    throw new Error("issue specification does not match issue-specification.v2");
  return Object.freeze({
    value: Object.freeze(structuredClone(value)) as IssueSpecificationV2,
    digest: digestJson(value),
  });
}

export function validateIssueSpecificationResult(input: {
  readonly request: IssueSpecificationEngineRequest;
  readonly result: EngineAdapterResult;
  readonly knownSecrets: readonly string[];
}):
  | { readonly ok: true; readonly value: ValidatedIssueSpecificationV2 }
  | { readonly ok: false; readonly stage: "identity" | "schema" | "secrets" } {
  if (
    input.result.workflow !== "issue_specification" ||
    input.result.outputContractVersion !== input.request.outputContractVersion ||
    input.result.outputSchemaId !== input.request.outputSchemaId ||
    input.result.engine.adapterId !== input.request.requestedEngine.adapterId ||
    input.result.engine.model !== input.request.requestedEngine.model ||
    input.result.engine.credentialMode !== input.request.requestedEngine.credentialMode
  ) {
    return { ok: false, stage: "identity" };
  }
  let value: ValidatedIssueSpecificationV2;
  try {
    value = validateIssueSpecificationV2(input.result.rawOutput);
  } catch {
    return { ok: false, stage: "schema" };
  }
  const serialized = JSON.stringify(value.value);
  if (input.knownSecrets.some((secret) => secret.length >= 8 && serialized.includes(secret))) {
    return { ok: false, stage: "secrets" };
  }
  return { ok: true, value };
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

export function renderIssueSpecificationV2(input: {
  readonly specification: ValidatedIssueSpecificationV2;
  readonly language: "en" | "ru";
  readonly issueNumber: number;
  readonly revision: number;
  readonly baseSha: string;
  readonly projectSizeResult?: ProjectSizeResult;
  readonly toolTrace?: readonly JsonValue[];
}): { readonly body: string; readonly bodyDigest: string } {
  const value = input.specification.value;
  const ru = input.language === "ru";
  const details = [
    ...list(ru ? "Не входит в задачу" : "Non-goals", value.non_goals),
    ...list(ru ? "Проверка" : "Validation", value.validation),
    ...list(ru ? "Риски" : "Risks", value.risks),
    ...list(ru ? "Evidence" : "Evidence", value.evidence_refs),
  ];
  const webSources = renderWebSourcesSpoiler({
    toolTrace: input.toolTrace ?? [],
    language: input.language,
    evidenceRefs: value.evidence_refs,
  });
  const body = [
    `# ${ru ? "Спецификация GROM" : "GROM specification"}, ${ru ? "ревизия" : "revision"} ${String(input.revision)}`,
    "",
    `**${ru ? "Состояние" : "State"}:** \`${value.state}\``,
    `**${ru ? "Базовая ревизия" : "Base"}:** \`${input.baseSha}\``,
    "",
    `## ${ru ? "Цель" : "Goal"}`,
    escapeMarkdown(value.goal),
    "",
    ...(input.projectSizeResult === undefined
      ? []
      : [
          "## ProjectV2 Size",
          `${ru ? "Результат" : "Result"}: ${escapeMarkdown(input.projectSizeResult.status)}${
            input.projectSizeResult.option === undefined
              ? ""
              : `; ${ru ? "значение" : "value"}: ${escapeMarkdown(input.projectSizeResult.option)}`
          }`,
          "",
        ]),
    ...list(ru ? "Открытые решения" : "Open decisions", value.open_decisions),
    ...list(ru ? "План" : "Plan", value.plan),
    ...list(ru ? "Приёмка" : "Acceptance", value.acceptance),
    ...(details.length === 0
      ? []
      : [
          "<details>",
          `<summary>${ru ? "Проверка и границы" : "Validation and boundaries"}</summary>`,
          "",
          ...details,
          "</details>",
          "",
        ]),
    ...(webSources === undefined ? [] : [webSources, ""]),
    `<!-- grom:specification:v2 issue=${String(input.issueNumber)} revision=${String(input.revision)} digest=${input.specification.digest} -->`,
  ].join("\n");
  return Object.freeze({ body, bodyDigest: digestJson(body) });
}
