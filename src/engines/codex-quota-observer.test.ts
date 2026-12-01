import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AnalysisContainerRequest } from "../analysis-container.js";
import { CodexQuotaObserver, parseCodexQuotaObservation } from "./codex-quota-observer.js";

const available = {
  rateLimits: null,
  rateLimitsByLimitId: {
    codex: {
      primary: { usedPercent: 29, windowDurationMins: 10_080, resetsAt: 1_800_000_000 },
      spendControlReached: false,
      rateLimitReachedType: null,
    },
  },
};

test("Codex quota parser selects the codex bucket and exposes reset time", () => {
  assert.deepEqual(parseCodexQuotaObservation(available), {
    visibility: "readable",
    limitReached: false,
    usedPercent: 29,
    resetsAtMs: 1_800_000_000_000,
  });
  assert.equal(
    parseCodexQuotaObservation({
      rateLimits: { primary: { usedPercent: 100, resetsAt: null } },
      rateLimitsByLimitId: null,
    }).limitReached,
    true,
  );
});

// A transient quota probe failure should leave completed stages intact while quota is available.
test("a transient probe failure is retried and the observation survives", async () => {
  let calls = 0;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        calls += 1;
        if (calls === 1) {
          return {
            containerName: "q",
            outcome: "timed_out",
            exitCode: null,
            stdout: "",
            stderr: "",
          };
        }
        return {
          containerName: "q",
          outcome: "completed",
          exitCode: 0,
          stdout: JSON.stringify(available),
          stderr: "",
        };
      },
    },
  });

  const result = await observer.observe("/snapshot", new AbortController().signal);
  assert.equal(result.usedPercent, 29);
  assert.equal(calls, 2);
});

test("a persistent probe failure still reports provider_unavailable after bounded retries", async () => {
  let calls = 0;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        calls += 1;
        return { containerName: "q", outcome: "completed", exitCode: 3, stdout: "", stderr: "" };
      },
    },
  });

  await assert.rejects(
    observer.observe("/snapshot", new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error);
      assert.equal((error as { code: string }).code, "provider_unavailable");
      return true;
    },
  );
  assert.equal(calls, 3);
});

test("a cancelled probe is not retried", async () => {
  let calls = 0;
  const controller = new AbortController();
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        calls += 1;
        controller.abort();
        return { containerName: "q", outcome: "timed_out", exitCode: null, stdout: "", stderr: "" };
      },
    },
  });

  await assert.rejects(observer.observe("/snapshot", controller.signal), (error: unknown) => {
    assert.equal((error as { code: string }).code, "cancelled");
    return true;
  });
  assert.equal(calls, 1);
});

function observerReturning(result: {
  readonly outcome: "completed" | "timed_out";
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr?: string;
}): CodexQuotaObserver {
  return new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        return { containerName: "q", stderr: "", ...result };
      },
    },
  });
}

async function operatorDiagnosticOf(observer: CodexQuotaObserver): Promise<string | null> {
  let diagnostic: string | null | undefined;
  await assert.rejects(
    observer.observe("/snapshot", new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof Error && "operatorDiagnostic" in error);
      diagnostic = (error as { operatorDiagnostic: string | null }).operatorDiagnostic;
      return true;
    },
  );
  return diagnostic ?? null;
}

test("a probe that exits early names the outcome and exit code for the operator", async () => {
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({ outcome: "completed", exitCode: 3, stdout: "" }),
    ),
    "quota probe outcome=completed exit=3",
  );
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({ outcome: "timed_out", exitCode: null, stdout: "" }),
    ),
    "quota probe outcome=timed_out exit=none",
  );
});

test("a probe whose stdout is not JSON names the parse phase, the exit code and the length", async () => {
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({ outcome: "completed", exitCode: 0, stdout: "" }),
    ),
    "quota probe phase=parse exit=0 stdout_chars=0",
  );
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({ outcome: "completed", exitCode: 0, stdout: "not json\n" }),
    ),
    "quota probe phase=parse exit=0 stdout_chars=8",
  );
});

// The provider can report a 401 refresh_token_reused only on stderr. Keeping that reason makes a
// silent parse failure diagnosable.
test("the provider's own explanation reaches the operator diagnostic", async () => {
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({
        outcome: "completed",
        exitCode: 3,
        stdout: "",
        stderr:
          "ERROR codex_login::auth::manager:\n  Failed to refresh token: 401 Unauthorized\n  code: refresh_token_reused\n",
      }),
    ),
    "quota probe outcome=completed exit=3 detail: ERROR codex_login::auth::manager:\n" +
      // Discard the rest of the token line because the value boundary is unknown. The adjacent line
      // preserves the reason.
      "Failed to refresh token (secret)\ncode: refresh_token_reused",
  );
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({ outcome: "completed", exitCode: 0, stdout: "", stderr: "   \n  " }),
    ),
    "quota probe phase=parse exit=0 stdout_chars=0",
  );
});

// Provider stderr can consist entirely of ANSI-colored text.
test("provider colour codes do not eat the operator diagnostic budget", async () => {
  const esc = String.fromCharCode(27);
  const diagnostic = await operatorDiagnosticOf(
    observerReturning({
      outcome: "completed",
      exitCode: 3,
      stdout: "",
      stderr: `${esc}[2m2026-09-17T20:52:59Z${esc}[0m ${esc}[31mERROR${esc}[0m app: no bubblewrap`,
    }),
  );
  assert.equal(
    diagnostic,
    "quota probe outcome=completed exit=3 detail: 2026-09-17T20:52:59Z ERROR app: no bubblewrap",
  );
});

test("credential-shaped provider output is redacted before it becomes a diagnostic", async () => {
  const diagnostic = await operatorDiagnosticOf(
    new CodexQuotaObserver({
      image: `sha256:${"a".repeat(64)}`,
      codexHomePath: "/operator/codex-home",
      forbiddenCredentialValues: ["hunter2"],
      retryDelayMs: 0,
      runner: {
        async run() {
          return {
            containerName: "q",
            outcome: "completed",
            exitCode: 3,
            stdout: "",
            // The diagnostic sanitizer recognizes key assignments and long runs. It can miss short
            // values, compound keys, and values separated from their keys by words.
            stderr:
              "credential abc123 rejected for hunter2, sk proj A1b2C3d4E5f6G7h8\n" +
              'client_secret:"abcdefghijklmnopqrstuvwxyz"\n' +
              "access_token=abcdefghijklmnopqrstuvwxyz\n" +
              "credential is abc123\n" +
              "refresh_token:\n  abcdefghijklmnopqrstuvwxyz\n" +
              "code: refresh_token_reused",
          };
        },
      },
    }),
  );
  assert.ok(diagnostic !== null);
  assert.equal(diagnostic.includes("hunter2"), false);
  assert.equal(diagnostic.includes("abc123"), false);
  assert.equal(diagnostic.includes("A1b2C3d4E5f6G7h8"), false);
  assert.equal(diagnostic.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.match(diagnostic, /credential \(secret\)/u);
  assert.match(diagnostic, /client_secret \(secret\)/u);
  assert.match(diagnostic, /access_token \(secret\)/u);
  // When a value wraps onto the next line, only the producer sees the complete field.
  assert.match(diagnostic, /refresh_token \(secret\)\n\(secret\)/u);

  // A credential-related name in a value can still describe a failure reason.
  assert.match(diagnostic, /code: refresh_token_reused$/u);
});

// The caller attaches stderr to invalid responses because the parser has no access to it.
test("a shape failure carries the provider explanation too", async () => {
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({
        outcome: "completed",
        exitCode: 0,
        stdout: JSON.stringify({ rateLimits: null, rateLimitsByLimitId: null }),
        stderr: "WARN account is in a degraded state",
      }),
    ),
    "quota probe phase=shape reason=snapshot_missing detail: WARN account is in a degraded state",
  );
});

test("a flood of provider output cannot push the operator diagnostic past its budget", async () => {
  const diagnostic = await operatorDiagnosticOf(
    observerReturning({
      outcome: "completed",
      exitCode: 3,
      stdout: "",
      stderr: `${"noise ".repeat(500)}refresh_token_reused`,
    }),
  );
  assert.ok(diagnostic !== null);
  assert.ok(diagnostic.length <= "quota probe outcome=completed exit=3 detail: ".length + 180);
  // The provider reports the reason on its last stderr line.
  assert.ok(diagnostic.endsWith("refresh_token_reused"));
});

test("a well-formed JSON of the wrong shape names the shape phase and the reason", () => {
  const reasonOf = (value: unknown): string | null => {
    try {
      parseCodexQuotaObservation(value);
    } catch (error) {
      return (error as { operatorDiagnostic: string | null }).operatorDiagnostic;
    }
    return null;
  };
  assert.equal(reasonOf([]), "quota probe phase=shape reason=response_not_object");
  assert.equal(reasonOf({}), "quota probe phase=shape reason=snapshot_missing");
  assert.equal(reasonOf({ rateLimits: {} }), "quota probe phase=shape reason=primary_missing");
  assert.equal(
    reasonOf({ rateLimits: { primary: { usedPercent: 101 } } }),
    "quota probe phase=shape reason=percent_invalid",
  );
  assert.equal(
    reasonOf({ rateLimits: { primary: { usedPercent: 1, resetsAt: -1 } } }),
    "quota probe phase=shape reason=reset_invalid",
  );
});

test("Codex quota observer uses a bounded read-only App Server probe", async () => {
  let captured: AnalysisContainerRequest | undefined;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: ["forbidden-value"],
    runner: {
      async run(request) {
        captured = request;
        return {
          containerName: "quota-probe",
          outcome: "completed",
          exitCode: 0,
          stdout: JSON.stringify(available),
          stderr: "",
        };
      },
    },
  });

  const result = await observer.observe("/snapshot", new AbortController().signal);
  assert.equal(result.usedPercent, 29);
  assert.deepEqual(captured?.allowedEnvironmentNames, []);
  assert.equal(captured?.providerControlPlane?.kind, "codex");
  assert.equal(
    captured?.providerControlPlane !== undefined &&
      "credentialDirectory" in captured.providerControlPlane
      ? captured.providerControlPlane.credentialDirectory
      : undefined,
    "/operator/codex-home",
  );
  assert.equal(captured?.timeoutMs, 10_000);
  assert.ok(captured?.command.join(" ").includes("account/rateLimits/read"));
  assert.ok(!captured?.command.join(" ").includes("turn/start"));
});

async function capturedProbeCommand(): Promise<readonly string[]> {
  let captured: AnalysisContainerRequest | undefined;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run(request) {
        captured = request;
        return {
          containerName: "q",
          outcome: "completed",
          exitCode: 0,
          stdout: JSON.stringify(available),
          stderr: "",
        };
      },
    },
  });
  await observer.observe("/snapshot", new AbortController().signal);
  assert.ok(captured !== undefined);
  return captured.command;
}

// The fake codex answers initialize, follows the selected mode, and always writes to stderr.
const fakeCodex = String.raw`
import { readFileSync } from "node:fs";
const [mode, answerPath] = process.argv.slice(2);
process.stderr.write("ERROR codex_login::auth::manager:\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const message = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\n");
    if (message.id !== 2) continue;
    if (mode === "answers") {
      const result = JSON.parse(readFileSync(answerPath, "utf8"));
      process.stdout.write(JSON.stringify({ id: 2, result }) + "\n");
    } else {
      process.stderr.write("  Failed to refresh token: 401 Unauthorized\n");
      process.stderr.write("  code: refresh_token_reused\n");
      process.exit(1);
    }
  }
});
`;

async function runProbeAgainstFakeCodex(
  mode: "answers" | "dies",
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  const directory = await mkdtemp(join(tmpdir(), "grom-probe-"));
  try {
    const script = join(directory, "fake-codex.mjs");
    const answerPath = join(directory, "answer.json");
    await writeFile(script, fakeCodex);
    await writeFile(answerPath, JSON.stringify(available));
    await writeFile(
      join(directory, "codex"),
      `#!/bin/sh\nexec ${process.execPath} ${script} ${mode} ${answerPath}\n`,
      { mode: 0o755 },
    );
    const [, ...args] = await capturedProbeCommand();
    const child = spawn(process.execPath, args, {
      env: { ...process.env, PATH: `${directory}:${process.env.PATH ?? ""}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", (value) => resolve(value));
    });
    return { code, stdout, stderr };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// A stubbed runner cannot catch a broken stdio configuration because it returns stderr without
// executing the script.
test("the embedded probe lets the provider explanation out of the container", async () => {
  const probe = await runProbeAgainstFakeCodex("dies");
  assert.notEqual(probe.code, 0);
  assert.match(probe.stderr, /code: refresh_token_reused/u);
  assert.equal(
    await operatorDiagnosticOf(
      observerReturning({
        outcome: "completed",
        exitCode: probe.code,
        stdout: probe.stdout,
        stderr: probe.stderr,
      }),
    ),
    "quota probe outcome=completed exit=1 detail: ERROR codex_login::auth::manager:\n" +
      "Failed to refresh token (secret)\ncode: refresh_token_reused",
  );
});

// Emit both records before exiting because process.exit can truncate the response.
test("the embedded probe does not truncate its answer while emitting stderr", async () => {
  const probe = await runProbeAgainstFakeCodex("answers");
  assert.equal(probe.code, 0);
  assert.match(probe.stderr, /codex_login::auth::manager/u);
  assert.equal(parseCodexQuotaObservation(JSON.parse(probe.stdout)).usedPercent, 29);
});

// Each attempt uses its own container. The first explains the failure and the third ends the run.
test("an explanation from an earlier attempt survives the silent attempts after it", async () => {
  const silent = { outcome: "timed_out" as const, exitCode: null, stdout: "", stderr: "" };
  const outcomes = [
    {
      outcome: "completed" as const,
      exitCode: 3,
      stdout: "",
      stderr: "ERROR codex_login::auth::manager:\n  code: refresh_token_reused\n",
    },
    silent,
    silent,
  ];
  let attempt = 0;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        const result = outcomes[attempt] ?? silent;
        attempt += 1;
        return { containerName: "q", ...result };
      },
    },
  });
  assert.equal(
    await operatorDiagnosticOf(observer),
    "quota probe outcome=timed_out exit=none earlier detail: " +
      "ERROR codex_login::auth::manager:\ncode: refresh_token_reused",
  );
});

// Unrelated text from the final probe must leave an earlier failure reason intact.
test("an explanation survives even when the terminal attempt explains something else", async () => {
  const later = {
    outcome: "completed" as const,
    exitCode: 3,
    stdout: "",
    stderr: "WARN sandbox is degraded\n",
  };
  const outcomes = [
    { ...later, stderr: "ERROR codex_login::auth::manager:\n  code: refresh_token_reused\n" },
    later,
    later,
  ];
  let attempt = 0;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        const result = outcomes[attempt] ?? later;
        attempt += 1;
        return { containerName: "q", ...result };
      },
    },
  });
  assert.equal(
    await operatorDiagnosticOf(observer),
    "quota probe outcome=completed exit=3 detail: WARN sandbox is degraded" +
      " earlier detail: ERROR codex_login::auth::manager:\ncode: refresh_token_reused",
  );
});

// A key starts after a delimiter such as a header, JSON field, or query parameter delimiter. A
// double colon is an exception.
test("credential keys are redacted in headers, JSON fields and query parameters", async () => {
  const value = "abcdefghijklmnopqrstuvwxyz";
  const diagnostic = await operatorDiagnosticOf(
    observerReturning({
      outcome: "completed",
      exitCode: 3,
      stdout: "",
      stderr:
        `Authorization: ${value}\n` +
        `{"api_key":"${value}"}\n` +
        `GET https://provider.invalid/cb?access_token=${value}\n` +
        "code: refresh_token_reused",
    }),
  );
  assert.ok(diagnostic !== null);
  assert.equal(diagnostic.includes(value), false);
  assert.match(diagnostic, /Authorization \(secret\)/u);
  assert.match(diagnostic, /api_key \(secret\)/u);
  assert.match(diagnostic, /cb\?access_token \(secret\)/u);
  assert.match(diagnostic, /code: refresh_token_reused$/u);
});

// Cover both a scheme in a value and a value under a key whose keyword appears in an unexpected
// position.
test("auth schemes and values carried over several lines are redacted too", async () => {
  const diagnostic = await operatorDiagnosticOf(
    observerReturning({
      outcome: "completed",
      exitCode: 3,
      stdout: "",
      stderr:
        "Basic YWFhYWFhYWFhYWFh\n" +
        "Authorization:\n  firstpartaaaaaaaa\n  secondpartaaaaaaaa\n" +
        "code: refresh_token_reused",
    }),
  );
  assert.ok(diagnostic !== null);
  assert.equal(diagnostic.includes("YWFhYWFhYWFhYWFh"), false);
  assert.equal(diagnostic.includes("firstpartaaaaaaaa"), false);
  assert.equal(diagnostic.includes("secondpartaaaaaaaa"), false);
  assert.match(diagnostic, /Basic \(secret\)/u);
  assert.match(diagnostic, /Authorization \(secret\)/u);
  assert.match(diagnostic, /code: refresh_token_reused$/u);
});

// A nonempty tail can be incidental output. A later probe can still supply the reason.
test("a warning from the first attempt does not block the explanation from the second", async () => {
  const silent = { outcome: "timed_out" as const, exitCode: null, stdout: "", stderr: "" };
  const outcomes = [
    { ...silent, outcome: "completed" as const, exitCode: 3, stderr: "WARN sandbox is degraded\n" },
    {
      ...silent,
      outcome: "completed" as const,
      exitCode: 3,
      stderr: "code: refresh_token_reused\n",
    },
    silent,
  ];
  let attempt = 0;
  const observer = new CodexQuotaObserver({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    forbiddenCredentialValues: [],
    retryDelayMs: 0,
    runner: {
      async run() {
        const result = outcomes[attempt] ?? silent;
        attempt += 1;
        return { containerName: "q", ...result };
      },
    },
  });
  assert.equal(
    await operatorDiagnosticOf(observer),
    "quota probe outcome=timed_out exit=none earlier detail: " +
      "WARN sandbox is degraded; code: refresh_token_reused",
  );
});
