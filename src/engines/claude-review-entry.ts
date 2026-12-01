import { serveClaudeReviewSession } from "./claude-review-runner.js";

async function* stdinLines(): AsyncIterable<string> {
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += String(chunk);
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      yield buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  }
  if (buffer.trim().length > 0) yield buffer;
}

function send(line: string): void {
  process.stdout.write(`${line}\n`);
}

const architecture = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
if (process.platform !== "linux" || architecture === null) {
  send(
    JSON.stringify({ type: "terminal", outcome: "failed", failureCode: "provider_unavailable" }),
  );
  process.exitCode = 1;
} else {
  await serveClaudeReviewSession({
    lines: stdinLines(),
    send,
    executable: `/opt/grom/node_modules/@anthropic-ai/claude-agent-sdk-linux-${architecture}/claude`,
  });
}
