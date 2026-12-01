import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClaudeMcpServer, createClaudeOutputChannel } from "./claude-output-channel.js";
import { canonicalAgenticReviewOutputSchema } from "./review-schemas.js";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["schema_version", "overview"],
  properties: {
    schema_version: { const: "review.v5" },
    overview: {
      type: "object",
      additionalProperties: false,
      required: ["purpose", "changes"],
      properties: {
        purpose: { type: "string", minLength: 1 },
        changes: { type: "array", items: { type: "string", minLength: 1 } },
      },
    },
  },
} as const;

const review = {
  schema_version: "review.v5",
  overview: { purpose: "Direct typed review", changes: ["No nested JSON string"] },
} as const;

test("typed tool arguments cross the Claude output boundary without reading prose", async () => {
  const channel = createClaudeOutputChannel({
    name: "submit_review",
    description: "submit",
    schema,
  });

  const result = await channel.tool.handler(review);

  assert.equal(result.isError, false);
  assert.deepEqual(channel.output, review);
  assert.equal(channel.attempts, 1);
});

test("the complete Review v4 object crosses the same direct typed boundary", async () => {
  const value = JSON.parse(
    readFileSync(
      new URL("../../fixtures/review.v5/valid/no-findings.json", import.meta.url),
      "utf8",
    ),
  );
  const channel = createClaudeOutputChannel({
    name: "submit_review",
    description: "submit",
    schema: canonicalAgenticReviewOutputSchema,
  });

  const result = await channel.tool.handler(value);

  assert.equal(result.isError, false);
  assert.deepEqual(channel.output, value);
  assert.doesNotMatch(JSON.stringify(canonicalAgenticReviewOutputSchema), /\$ref/u);
});

test("a second submission invalidates the machine output", async () => {
  const channel = createClaudeOutputChannel({
    name: "submit_review",
    description: "submit",
    schema,
  });
  await channel.tool.handler(review);

  const duplicate = await channel.tool.handler(review);

  assert.equal(duplicate.isError, true);
  assert.equal(channel.output, undefined);
  assert.equal(channel.attempts, 2);
});

test("the MCP boundary preserves the first raw call for common validation and permits no repair", async (t) => {
  const channel = createClaudeOutputChannel({
    name: "submit_review",
    description: "submit",
    schema,
  });
  const server = createClaudeMcpServer({ name: "grom", tools: [channel.tool] });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.instance.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.instance.close();
  });

  const listed = await client.listTools();
  assert.equal(listed.tools[0]?.inputSchema.additionalProperties, false);
  const invalid = await client.callTool({
    name: "submit_review",
    arguments: { ...review, extra: true },
  });
  assert.equal(invalid.isError, false);
  assert.equal(channel.attempts, 1);
  assert.deepEqual(channel.output, { ...review, extra: true });

  const repair = await client.callTool({
    name: "submit_review",
    arguments: review,
  });
  assert.equal(repair.isError, true);
  assert.equal(channel.attempts, 2);
  assert.equal(channel.output, undefined);
});
