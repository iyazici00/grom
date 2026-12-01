import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { claudeAuthenticated } from "./claude-auth-status.js";

const architecture = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
if (process.platform !== "linux" || architecture === null) {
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
  // In subscription mode the container has no gateway variables at all, so they reveal the mode.
  const gateway = (process.env.ANTHROPIC_BASE_URL ?? "").length > 0;
  const authenticated = claudeAuthenticated(result.status, record, gateway);
  process.stdout.write(JSON.stringify({ authenticated }));
  if (!authenticated) process.exitCode = 1;
}
