import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import Ajv2020Module, { type AnySchemaObject, type ValidateFunction } from "ajv/dist/2020.js";

const contracts = [
  {
    name: "finding-location.v1",
    id: "urn:grom:schema:finding-location:v1",
    schema: "finding-location.v1.schema.json",
  },
  {
    name: "context-manifest.v1",
    id: "urn:grom:schema:context-manifest:v1",
    schema: "context-manifest.v1.schema.json",
  },
  {
    name: "context-manifest.v4",
    id: "urn:grom:schema:context-manifest:v4",
    schema: "context-manifest.v4.schema.json",
  },
  {
    name: "review.v5",
    id: "urn:grom:schema:review:v5",
    schema: "review.v5.schema.json",
  },
  {
    name: "issue-analysis.v1",
    id: "urn:grom:schema:issue-analysis:v1",
    schema: "issue-analysis.v1.schema.json",
  },
  {
    name: "issue-specification.v2",
    id: "urn:grom:schema:issue-specification:v2",
    schema: "issue-specification.v2.schema.json",
  },
] as const;

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function loadValidators(): Promise<Map<string, ValidateFunction>> {
  const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
  const schemas = await Promise.all(
    contracts.map(
      async ({ schema }) => readJson(join("schemas", schema)) as Promise<AnySchemaObject>,
    ),
  );

  for (const schema of schemas) {
    ajv.addSchema(schema);
  }

  return new Map(
    contracts.map(({ id, name }, index) => {
      const schema = schemas[index];
      assert.ok(schema);
      const validator = ajv.getSchema(id);
      assert.ok(validator, `schema ${name} must have a resolvable $id`);
      return [name, validator];
    }),
  );
}

async function fixturePaths(contract: string, outcome: "valid" | "invalid"): Promise<string[]> {
  const directory = join("fixtures", contract, outcome);
  return (await readdir(directory))
    .filter((entry) => entry.endsWith(".json"))
    .sort()
    .map((entry) => join(directory, entry));
}

test("published JSON Schemas accept valid fixtures and reject invalid fixtures", async (t) => {
  const validators = await loadValidators();

  for (const { name } of contracts) {
    const validate = validators.get(name);
    assert.ok(validate);

    const valid = await fixturePaths(name, "valid");
    const invalid = await fixturePaths(name, "invalid");
    assert.ok(valid.length > 0, `${name} must publish at least one valid fixture`);
    assert.ok(invalid.length > 0, `${name} must publish at least one invalid fixture`);

    await t.test(`${name}: valid fixtures`, async () => {
      for (const path of valid) {
        const fixture = await readJson(path);
        assert.equal(validate(fixture), true, `${path}: ${JSON.stringify(validate.errors)}`);
      }
    });

    await t.test(`${name}: invalid fixtures`, async () => {
      for (const path of invalid) {
        const fixture = await readJson(path);
        assert.equal(validate(fixture), false, `${path} unexpectedly passed validation`);
      }
    });
  }
});
