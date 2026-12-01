import assert from "node:assert/strict";
import test from "node:test";
import type { AnalysisContainerSession, AnalysisContainerResult } from "../analysis-container.js";
import { CodexAppServerContainerTransport } from "./codex-app-server-container-transport.js";

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

test("container transport carries strict JSONL and delegates stop", async () => {
  const sent: string[] = [];
  let stopped = false;
  const session: AnalysisContainerSession = {
    lines: lines(["", '{"id":1,"result":{}}']),
    completion: Promise.resolve({} as AnalysisContainerResult),
    send: (line) => sent.push(line),
    stop: () => {
      stopped = true;
    },
  };
  const transport = new CodexAppServerContainerTransport(session);
  transport.send({ id: 1, method: "initialize" });
  assert.deepEqual(sent, ['{"id":1,"method":"initialize"}']);
  const received: unknown[] = [];
  for await (const message of transport.messages) received.push(message);
  assert.deepEqual(received, [{ id: 1, result: {} }]);
  transport.stop();
  assert.equal(stopped, true);
});

test("container transport rejects non-JSON provider output", async () => {
  const session: AnalysisContainerSession = {
    lines: lines(["not-json"]),
    completion: Promise.resolve({} as AnalysisContainerResult),
    send: () => undefined,
    stop: () => undefined,
  };
  const transport = new CodexAppServerContainerTransport(session);
  await assert.rejects(async () => {
    for await (const _message of transport.messages) void _message;
  }, /invalid JSONL/u);
});
