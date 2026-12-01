import type { AnalysisContainerRequest, AnalysisContainerResult } from "../analysis-container.js";
import { runAnalysisContainer } from "../analysis-container.js";
import { GROM_VERSION } from "../version.js";
import { EngineExecutionError, type EngineQuotaObservation } from "./contract.js";

interface CodexQuotaObserverOptions {
  readonly image: string;
  readonly codexHomePath: string;
  readonly forbiddenCredentialValues: readonly string[];
  readonly runner?: { run(request: AnalysisContainerRequest): Promise<AnalysisContainerResult> };
  readonly retryDelayMs?: number;
}

const quotaProbeAttempts = 3;
const probeDetailChars = 180;
const probeDetailMarker = " detail: ";
const earlierDetailMarker = " earlier detail: ";
// Length of the `attempts.operator_diagnostic` column, enforced by a CHECK in `migrations/0020`.
const diagnosticLimit = 256;
const opaqueProbeRun = /[A-Za-z0-9_+=~-]{16,}/gu;
// A field starts at anything that does not continue a name; `:` is excluded, otherwise `auth` inside
// `codex_login::auth::manager` would strip the whole module path.
const namedValue = /(?<![A-Za-z0-9_.:-])([A-Za-z][A-Za-z0-9_.-]*)"?(?:([:=])|[ \t](?=\S))/gu;
const credentialStem =
  /^(?:apikey|auth|basic|bearer|cookie|credential|digest|jwt|key|negotiate|ntlm|passw|secret|session|signature|token)/u;
const ansiSequence = /\p{Cc}\[[0-9;]*m/gu;

function isCredentialName(name: string): boolean {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[_.-]+/u)
    .some((part) => credentialStem.test(part));
}

// The provider explains a failure only in stderr: the exit code does not distinguish expired
// credentials, an exhausted quota, or a crashed app-server. That text reaches the operator as prose,
// which must not be parsed into reason codes (`AGENTS.md`), so here at the producer the line is cut
// from the first name with a credential segment to the end: where a value ends in foreign prose is
// unknown, and the shared sanitizer does not catch `client_secret=` or `credential is abc123`. Name
// segments are matched by prefix: `authorization` is `auth`, and all spellings cannot be listed upfront.
function redactProbeLine(
  line: string,
  secrets: readonly string[],
): { readonly text: string; readonly valueFollows: boolean } {
  let redacted = line;
  for (const secret of secrets) {
    if (secret.length > 0) redacted = redacted.replaceAll(secret, "(secret)");
  }
  redacted = redacted.replace(opaqueProbeRun, (run) => (/[0-9]/u.test(run) ? "(opaque)" : run));
  for (const match of redacted.matchAll(namedValue)) {
    const name = match[1] ?? "";
    if (!isCredentialName(name)) continue;
    return {
      text: `${redacted.slice(0, match.index)}${name} (secret)`,
      valueFollows: redacted.slice(match.index + match[0].length).trim().length === 0,
    };
  }
  return { text: redacted, valueFollows: false };
}

// Line breaks are kept but indentation is stripped: `sanitizeText` in `src/logger.ts` cuts from the
// word `token` to the end of the line, including space-indented continuations, so as a single line
// the tail would lose everything after `Failed to refresh token` in the journal, including the failure cause.
function probeDetail(stderr: string, secrets: readonly string[]): string {
  const lines: string[] = [];
  let pending: "none" | "value" | "continuation" = "none";
  for (const raw of stderr.split("\n")) {
    const line = raw.replace(ansiSequence, "").replace(/\s+/gu, " ").trim();
    if (line.length === 0) continue;
    // A value under a key may span several lines: an indented line is a continuation, matching how
    // `sanitizeText` in `src/logger.ts` interprets it.
    if (pending === "value" || (pending === "continuation" && /^[ \t]/u.test(raw))) {
      if (lines.at(-1) !== "(secret)") lines.push("(secret)");
      pending = "continuation";
      continue;
    }
    const { text, valueFollows } = redactProbeLine(line, secrets);
    lines.push(text);
    pending = valueFollows ? "value" : "none";
  }
  const detail = lines.join("\n").slice(-probeDetailChars);
  // The separator is space-delimited: attached to the value, it would turn `exit=3` into `exit=(value)`.
  return detail.length === 0 ? "" : `${probeDetailMarker}${detail}`;
}

function providerDetailOf(error: unknown): string {
  if (!(error instanceof EngineExecutionError) || error.operatorDiagnostic === null) return "";
  const marker = error.operatorDiagnostic.indexOf(probeDetailMarker);
  return marker < 0 ? "" : error.operatorDiagnostic.slice(marker + probeDetailMarker.length);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const appServerProbe = String.raw`
import { spawn } from "node:child_process";
const child = spawn("codex", ["app-server", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
let buffer = "";
let diagnosis = "";
let settled = false;
let quitting = false;
// A tail, not a stream: the container output budget is shared by stdout and stderr, and a chatty
// provider would otherwise crowd out the very response the probe was started for.
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { diagnosis = (diagnosis + chunk).slice(-2048); });
let answer;
let guard;
// process.exit truncates a pending pipe write, so both writes are issued and the process exits on
// its own once they are flushed. A forced exit is only an emergency bound.
const quit = (code) => {
  if (quitting) return;
  quitting = true;
  clearTimeout(guard);
  process.exitCode = code;
  if (answer !== undefined) process.stdout.write(answer);
  if (diagnosis.trim().length > 0) process.stderr.write(diagnosis);
  setTimeout(() => process.exit(code), 1000).unref();
};
// The provider writes the cause as its last line, and the child's exit event can precede it; close cannot.
const finish = (code, value) => {
  if (settled) return;
  settled = true;
  if (value !== undefined) answer = JSON.stringify(value) + "\n";
  child.kill("SIGTERM");
  child.once("close", () => quit(code));
  guard = setTimeout(() => quit(code), 500);
};
child.on("error", () => finish(2));
child.on("exit", (code) => { if (!settled) finish(code === 0 ? 2 : (code ?? 2)); });
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === 1 && message.result !== undefined) {
      child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
      child.stdin.write(JSON.stringify({ method: "account/rateLimits/read", id: 2 }) + "\n");
    }
    if (message.id === 2) finish(message.result === undefined ? 3 : 0, message.result);
  }
});
child.stdin.write(JSON.stringify({
  method: "initialize",
  id: 1,
  params: {
    clientInfo: { name: "grom", title: null, version: "${GROM_VERSION}" },
    capabilities: { experimentalApi: true, requestAttestation: false }
  }
}) + "\n");
setTimeout(() => finish(4), 8000).unref();
`;

function finitePercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new EngineExecutionError(
      "Codex quota percentage is invalid",
      "provider_unavailable",
      null,
      "quota probe phase=shape reason=percent_invalid",
    );
  }
  return value;
}

export function parseCodexQuotaObservation(value: unknown): EngineQuotaObservation {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new EngineExecutionError(
      "Codex quota response is invalid",
      "provider_unavailable",
      null,
      "quota probe phase=shape reason=response_not_object",
    );
  }
  const response = value as Record<string, unknown>;
  const byLimit = response.rateLimitsByLimitId;
  const fallback = response.rateLimits;
  const snapshot =
    byLimit !== null && !Array.isArray(byLimit) && typeof byLimit === "object"
      ? (byLimit as Record<string, unknown>).codex
      : fallback;
  if (snapshot === null || Array.isArray(snapshot) || typeof snapshot !== "object") {
    throw new EngineExecutionError(
      "Codex quota snapshot is missing",
      "provider_unavailable",
      null,
      "quota probe phase=shape reason=snapshot_missing",
    );
  }
  const record = snapshot as Record<string, unknown>;
  const primary = record.primary;
  if (primary === null || Array.isArray(primary) || typeof primary !== "object") {
    throw new EngineExecutionError(
      "Codex primary quota window is missing",
      "provider_unavailable",
      null,
      "quota probe phase=shape reason=primary_missing",
    );
  }
  const window = primary as Record<string, unknown>;
  const usedPercent = finitePercent(window.usedPercent);
  const resetsAt = window.resetsAt;
  const resetsAtMs =
    resetsAt === null
      ? null
      : Number.isSafeInteger(resetsAt) && Number(resetsAt) >= 0
        ? Number(resetsAt) * 1000
        : (() => {
            throw new EngineExecutionError(
              "Codex quota reset time is invalid",
              "provider_unavailable",
              null,
              "quota probe phase=shape reason=reset_invalid",
            );
          })();
  return Object.freeze({
    visibility: "readable",
    limitReached:
      usedPercent >= 100 ||
      record.spendControlReached === true ||
      typeof record.rateLimitReachedType === "string",
    usedPercent,
    resetsAtMs,
  });
}

export class CodexQuotaObserver {
  readonly #image: string;
  readonly #codexHomePath: string;
  readonly #forbiddenCredentialValues: readonly string[];
  readonly #runner: { run(request: AnalysisContainerRequest): Promise<AnalysisContainerResult> };
  readonly #retryDelayMs: number;

  constructor(options: CodexQuotaObserverOptions) {
    this.#image = options.image;
    this.#codexHomePath = options.codexHomePath;
    this.#forbiddenCredentialValues = [...options.forbiddenCredentialValues];
    this.#runner = options.runner ?? { run: runAnalysisContainer };
    this.#retryDelayMs = options.retryDelayMs ?? 2_000;
  }

  // A single transient failure of the 10-second probe once cost a run with completed stages, so a
  // blip is survived with a bounded retry; cancellation is never retried.
  async observe(snapshotPath: string, signal: AbortSignal): Promise<EngineQuotaObservation> {
    let lastError: unknown;
    const explanations: string[] = [];
    for (let attempt = 0; attempt < quotaProbeAttempts; attempt += 1) {
      if (signal.aborted) throw new EngineExecutionError("Codex quota read cancelled", "cancelled");
      if (attempt > 0) await abortableDelay(this.#retryDelayMs, signal);
      try {
        return await this.#observeOnce(snapshotPath, signal);
      } catch (error) {
        if (error instanceof EngineExecutionError && error.code === "cancelled") throw error;
        lastError = error;
        const detail = providerDetailOf(error);
        if (detail.length > 0 && !explanations.includes(detail)) explanations.push(detail);
      }
    }
    // Each attempt has its own container and app-server: the probe that explained the failure may be
    // the first, while a silent third becomes terminal, and the cause would be lost with it.
    if (lastError instanceof EngineExecutionError) {
      const terminal = lastError.operatorDiagnostic ?? "quota probe";
      const earlier = explanations.filter((detail) => !terminal.includes(detail));
      const room = diagnosticLimit - terminal.length - earlierDetailMarker.length;
      if (earlier.length > 0 && room >= 32) {
        throw new EngineExecutionError(
          lastError.message,
          lastError.code,
          lastError.retryAfterMs,
          `${terminal}${earlierDetailMarker}${earlier.join("; ").slice(-room)}`,
        );
      }
    }
    throw lastError;
  }

  async #observeOnce(snapshotPath: string, signal: AbortSignal): Promise<EngineQuotaObservation> {
    if (signal.aborted) throw new EngineExecutionError("Codex quota read cancelled", "cancelled");
    const result = await this.#runner.run({
      image: this.#image,
      snapshotPath,
      command: ["node", "--input-type=module", "--eval", appServerProbe],
      environmentSource: process.env,
      allowedEnvironmentNames: [],
      forbiddenCredentialValues: this.#forbiddenCredentialValues,
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
      signal,
      providerControlPlane: { kind: "codex", credentialDirectory: this.#codexHomePath },
    });
    if (signal.aborted) throw new EngineExecutionError("Codex quota read cancelled", "cancelled");
    if (result.outcome !== "completed" || result.exitCode !== 0) {
      throw new EngineExecutionError(
        "Codex quota is unavailable",
        "provider_unavailable",
        null,
        `quota probe outcome=${result.outcome} exit=${String(result.exitCode ?? "none")}` +
          probeDetail(result.stderr, this.#forbiddenCredentialValues),
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(result.stdout.trim());
    } catch {
      throw new EngineExecutionError(
        "Codex quota response is invalid",
        "provider_unavailable",
        null,
        `quota probe phase=parse exit=${String(result.exitCode ?? "none")} ` +
          `stdout_chars=${String(result.stdout.trim().length)}` +
          probeDetail(result.stderr, this.#forbiddenCredentialValues),
      );
    }
    try {
      return parseCodexQuotaObservation(value);
    } catch (error) {
      // The parser is pure and never sees stderr, and a shape failure is a provider failure like any other.
      if (!(error instanceof EngineExecutionError) || error.operatorDiagnostic === null)
        throw error;
      throw new EngineExecutionError(
        error.message,
        error.code,
        error.retryAfterMs,
        error.operatorDiagnostic + probeDetail(result.stderr, this.#forbiddenCredentialValues),
      );
    }
  }
}
