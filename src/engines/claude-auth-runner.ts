import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { claudeAuthenticated, parseClaudeAuthMode } from "./claude-auth-status.js";

const architecture = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
const mode = parseClaudeAuthMode(process.argv[2]);
if (process.platform !== "linux" || architecture === null || mode === undefined) {
  process.stdout.write(JSON.stringify({ authenticated: false }));
  process.exitCode = 2;
} else {
  const executable = resolve(
    `/opt/grom/node_modules/@anthropic-ai/claude-agent-sdk-linux-${architecture}/claude`,
  );
  const result = spawnSync(executable, ["auth", "status", "--json"], {
    encoding: "utf8",
    env: process.env,
    shell: false,
    timeout: 5_000,
  });
  let status: unknown;
  try {
    status = JSON.parse(result.stdout);
  } catch {
    status = null;
  }
  const record =
    status !== null && typeof status === "object" && !Array.isArray(status)
      ? (status as Record<string, unknown>)
      : {};
  const authenticated = claudeAuthenticated(result.status, record, mode);
  process.stdout.write(JSON.stringify({ authenticated }));
  if (!authenticated) process.exitCode = 1;
}
