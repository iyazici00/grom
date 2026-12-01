import { readFileSync } from "node:fs";
import Ajv2020Module, { type AnySchemaObject, type ValidateFunction } from "ajv/dist/2020.js";
import { reportSchemaVersion } from "./report.js";

let compiled: ValidateFunction | null = null;

function validator(): ValidateFunction {
  if (compiled !== null) return compiled;
  const schema = JSON.parse(
    readFileSync(new URL(`../schemas/${reportSchemaVersion}.schema.json`, import.meta.url), "utf8"),
  ) as AnySchemaObject;
  const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
  ajv.addFormat("date-time", {
    type: "string",
    validate: (value: string) => !Number.isNaN(Date.parse(value)),
  });
  compiled = ajv.compile(schema);
  return compiled;
}

/** Violations carry only location and keyword so report data never reaches the operator channel. */
export function validateReportContract(report: unknown): readonly string[] {
  const validate = validator();
  if (validate(report)) return [];
  return (validate.errors ?? []).map((error) => `${error.instancePath} ${error.keyword}`);
}
