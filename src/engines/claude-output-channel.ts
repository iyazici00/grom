import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { JsonValue } from "./contract.js";

function schemaRecord(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function bounded(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// The SDK MCP server accepts a zod shape, while the controller passes closed JSON Schemas for tools.
// Exactly the flat subset they use is supported; Review publishes its own schema directly.
export function toolInputShape(schema: JsonValue): Record<string, z.ZodType> {
  const root = schemaRecord(schema, "tool input schema");
  const properties = schemaRecord(root.properties ?? {}, "tool input properties");
  const required = new Set(
    Array.isArray(root.required) ? root.required.map((name) => String(name)) : [],
  );
  const shape: Record<string, z.ZodType> = {};
  for (const [name, rawProperty] of Object.entries(properties)) {
    const property = schemaRecord(rawProperty, `tool input property ${name}`);
    let field: z.ZodType;
    if (property.type === "string") {
      let text = z.string();
      const minLength = bounded(property.minLength);
      const maxLength = bounded(property.maxLength);
      if (minLength !== undefined) text = text.min(minLength);
      if (maxLength !== undefined) text = text.max(maxLength);
      field = text;
    } else if (property.type === "integer") {
      let integer = z.number().int();
      const minimum = bounded(property.minimum);
      const maximum = bounded(property.maximum);
      if (minimum !== undefined) integer = integer.min(minimum);
      if (maximum !== undefined) integer = integer.max(maximum);
      field = integer;
    } else {
      // Complex structure (enum, object, array) is validated by the tool owner, not the bridge.
      field = z.unknown();
    }
    shape[name] = required.has(name) ? field : field.optional();
  }
  return shape;
}

interface ClaudeOutputChannel {
  readonly tool: ClaudeMcpTool;
  readonly attempts: number;
  readonly output: JsonValue | undefined;
}

interface ClaudeMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
  readonly handler: (argumentsValue: JsonValue) => Promise<CallToolResult>;
}

function advertisedSchema(schema: JsonValue): Record<string, unknown> {
  const { $id: _id, $schema: _schema, ...body } = schemaRecord(schema, "tool input schema");
  return body;
}

export function createClaudeMcpServer(input: {
  readonly name: string;
  readonly tools: readonly ClaudeMcpTool[];
}): McpSdkServerConfigWithInstance {
  const tools = new Map(input.tools.map((spec) => [spec.name, spec]));
  if (tools.size !== input.tools.length) throw new Error("duplicate MCP tool name");
  const server = new McpServer(
    { name: input.name, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: input.tools.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: advertisedSchema(spec.inputSchema),
      _meta: { "anthropic/alwaysLoad": true },
    })),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const spec = tools.get(request.params.name);
    if (spec === undefined) {
      return { content: [{ type: "text", text: "unknown tool" }], isError: true };
    }
    const argumentsValue = (request.params.arguments ?? {}) as JsonValue;
    return await spec.handler(argumentsValue);
  });
  return { type: "sdk", name: input.name, instance: server };
}

export function createClaudeOutputChannel(input: {
  readonly name: string;
  readonly description: string;
  readonly schema: JsonValue;
}): ClaudeOutputChannel {
  let attempts = 0;
  let output: JsonValue | undefined;
  const toolDefinition: ClaudeMcpTool = {
    name: input.name,
    description: input.description,
    inputSchema: input.schema,
    handler: async (argumentsValue) => {
      attempts += 1;
      if (attempts !== 1) {
        output = undefined;
        return {
          content: [{ type: "text" as const, text: "output already submitted" }],
          isError: true,
        };
      }
      output = argumentsValue;
      return {
        content: [{ type: "text" as const, text: "output accepted; end the session" }],
        isError: false,
      };
    },
  };
  return {
    tool: toolDefinition,
    get attempts() {
      return attempts;
    },
    get output() {
      return output;
    },
  };
}
