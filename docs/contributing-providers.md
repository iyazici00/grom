# Contributing a Provider Adapter

This guide is for contributors who want GROM to run inference on a provider other than the two it supports today, Codex and Claude. It names the code an adapter touches, the invariants it must keep, and the checks a pull request has to pass. For how operators configure the existing providers, see [`providers.md`](providers.md); for where provider support is heading, see [`ROADMAP.md`](../ROADMAP.md).

Read [`CONSTITUTION.md`](../CONSTITUTION.md), [`AGENTS.md`](../AGENTS.md), and [`product/review-invariants.md`](product/review-invariants.md) in full before you start. They outrank this guide, and the symbols named here can move: when this guide and the code disagree, the code and its tests are right.

## What an Adapter Is

All inference goes through the provider-neutral `EngineAdapter` boundary in `src/engines/contract.ts`. The coordinator knows nothing about a provider beyond that contract. An adapter decides only *how to hold a conversation with one provider*. It does not decide what the model is asked, which repository tools exist, when a review may complete, how output is validated, or what gets published — those belong to shared code and are identical for every provider.

## 1. The Integration Surface

Adding a provider is not a one-file change. It has two parts: implementing the contract, and extending the closed provider identity that the rest of the codebase assumes.

### 1.1 The Contract (`src/engines/contract.ts`)

| Symbol | Role |
| --- | --- |
| `EngineAdapter<R>` | The interface to implement: a `descriptor`, `execute(request, signal)`, and an optional `observeQuota(request, signal)`. |
| `EngineDescriptor` | Static self-description: `protocolVersion` (`engine-adapter.v1`), `adapterId`, `adapterVersion`, `model`, `credentialMode`, `quotaVisibility`, the supported `workflows` and `outputSchemaIds`, `requiredEnvironmentNames`, and `reviewProtocol`. |
| `ReviewEngineRequest`, `TriageEngineRequest`, `IssueSpecificationEngineRequest` | The three request shapes (together `EngineRequest`), one per workflow: `pull_request_review`, `issue_triage`, `issue_specification`. Each carries exact revisions, the prompt and its digest, the context manifest, a read-only snapshot, and `budgets`. |
| `EngineAdapterResult` | What `execute` returns: engine identity, `usage`, `responseDigest`, `rawOutput`, and optionally `evidenceObservations`, `toolTrace`, and `toolTraceDigest`. |
| `EngineExecutionError`, `EngineFailureCode` | The only failure vocabulary. Every failure maps to one registered code (`invalid_output`, `rate_limited`, `provider_unavailable`, and so on) and carries `measuredUsage` when the provider reported it. |
| `AGENTIC_TOOL_REGISTRY`, `AgenticToolEventV1` | The single runtime registry of journaled tool event names. A name outside the registry is rejected as `invalid_output`. |
| `executeEngine`, `assertEngineAdapterResult` | The wrapper every call goes through. It freezes the request, rejects any credential found in it, enforces the deadline and cancellation, and validates the result envelope. |
| `engineProvider()` | Derives the provider from an adapter ID. See [1.3](#13-provider-identity-is-a-closed-set). |

`TrustedEvidenceObservation` lives in `src/review-policy.ts`. It is the only form in which a tool result or a web page becomes evidence a finding can cite, and adapters never construct one themselves.

### 1.2 The Shared Agentic Runner (`src/engines/agentic-review-runner.ts`)

An adapter does not write its own review loop. Both existing adapters call `runAgenticReview`, which owns the repository tool broker, the `submit_finding` / `withdraw_finding` / `request_review_completion` tools, the completion challenge, and the tool journal. The provider-specific part is an `AgenticTurnDriver`: one `runTurn` method that receives the prompt, the base instructions, the output schema, the tool specifications, and four callbacks (`executeTool`, `observeHostedWeb`, `onToolResult`, `canCompleteReview`). `CodexTurnDriver` (`src/engines/codex-agentic-review.ts`) and `ClaudeTurnDriver` (`src/engines/claude-agent-turn.ts`) are the two reference implementations.

Shared inputs an adapter must use unchanged:

- **Instructions:** `leadReviewInstructions`, `issueAnalysisInstructions`, and `issueSpecificationInstructions`. Every provider receives the same quality instructions; there is no provider-specific prompt variant.
- **Output contracts:** the canonical schemas in `src/engines/review-schemas.ts` (`canonicalAgenticReviewTurnOutputSchema`, `canonicalIssueAnalysisOutputSchema`, `canonicalIssueSpecificationOutputSchema`). Both providers satisfy identical model-owned canonical fields with no provider-specific output shape and no JSON-in-string encoding. Where a provider restricts JSON Schema features (for example, `src/engines/codex-subscription-engine.ts` adapts schemas across all three workflows so fields like `prior_finding_statuses` and `metadata.size` are required in Codex's strict subset), the transformation must map losslessly back to the canonical contract.

An adapter must support all three workflows. `src/architecture.test.ts` asserts that the existing engines wire the issue analysis and specification schemas directly, and a new adapter is held to the same standard.

### 1.3 Provider Identity Is a Closed Set

This is the part most likely to be underestimated. Provider identity is currently the literal union `"codex" | "claude"`, and `engineProvider()` resolves it with a prefix test:

```ts
export function engineProvider(adapterId: string): "codex" | "claude" {
  return adapterId.startsWith("claude") ? "claude" : "codex";
}
```

Any adapter ID that does not start with `claude` is therefore mapped to `codex`, inheriting Codex's quota checks, token billing accounting, and public provider attribution (while weighted routing selection comes from configuration/weights in `provider-routing-engine.ts` and cache accounting semantics are supplied by each `AgenticTurnDriver`). A genuinely new provider has to extend the union everywhere it is spelled out:

| Area | Files | What assumes two providers |
| --- | --- | --- |
| Identity and accounting | `src/engines/contract.ts` | `engineProvider()`, the routing assignment `provider` and `weights`, `billedInputTokens()`, `cacheHitRatio()` |
| Cache semantics | `src/engines/agentic-review-runner.ts` | `CacheSemantics` and `measuredAgenticUsage()`: whether cached input is a subset of reported input or reported alongside it |
| Routing and failover | `src/engines/provider-routing-engine.ts`, `src/quota-aware-engine.ts` | The provider factories, weighted selection, and a fallback rule written as "the other one of two" |
| Instance configuration | `schemas/grom-config.v1.schema.json`, `src/grom-config.ts` | `engine.providers.*`, `engine.routing.provider`, `engine.routing.weights`, and the credential modes of each provider |
| Public reports | `schemas/grom-report.v1.schema.json` | Report `provider` enum and `routing_weights` keys (`codex`, `claude`) |
| Coordinator wiring | `src/serve.ts`, `src/operator.ts` | Image and credential provisioning checks, engine construction, tool-journal binding, and `grom doctor` |
| Container launch | `src/analysis-container.ts` | The `providerControlPlane` kinds and their credential mounts |
| Local review | `src/engines/local-review-engine.ts`, `src/review-local.ts`, `src/cli.ts` | Provider and credential resolution, default images, the `--engine` vocabulary, and usage text |
| Maintainer stand | `scripts/local-stand.mjs` | `--engine`, the `GROM_STAND_*` image and credential variables |
| Persistence | `src/storage/repository.ts`, `src/storage/sqlite-repository.ts`, `src/storage/report-storage.ts`, `migrations/` | Typed provider columns; `0001_initial.sql` constrains them with `CHECK (provider IN ('codex', 'claude'))` and stores per-provider weight columns |
| Logging and rendering | `src/logger.ts`, `src/review-renderer.ts` | The log record's `provider` field and the provider name shown in the published Review |

Two consequences follow from that table:

- **A new provider needs a new migration.** Migrations are append-only, so the provider `CHECK` constraints in `0001_initial.sql` are relaxed by a new `migrations/NNNN_*.sql` file, never by editing the baseline. The Constitution's Principle 15 prefers structural validity over closed enums in SQLite; a migration that touches these columns should move in that direction rather than add a third literal.
- **Configuration schema changes follow the schema rules.** `grom-config.v1` is produced and consumed inside the same image, so a backward-compatible extension stays in `v1`; an incompatible change bumps the version. Add fixtures under `fixtures/` for both valid and invalid shapes.

Because of this breadth, consider splitting the work: first a pull request that generalizes provider identity without adding a provider, then one that adds the adapter. Each stays a focused slice.

## 2. Invariants an Adapter Must Keep

These are enforced by `src/architecture.test.ts` (run by `npm test`) and by the container acceptance suite (`npm run test:security-container`). Several assertions name the existing adapter files explicitly, so a new adapter must be added to those assertions; passing because the test does not know your file exists is not compliance.

### 2.1 Networked Control Plane, Offline Compute

GROM runs model work in separate containers with opposite privileges (see [`architecture.md`](architecture.md)):

- **The provider control plane** talks to the provider. It has network access and receives credentials according to its credential mode: an environment allowlist for API keys and gateway tokens, or a mounted credential home (`codex-home` / `claude-home`) in `subscription` mode. It gets no writable workspace and never constructs the repository tool broker.
- **The compute container** runs `repo_shell`. It starts with `--network none`, has an ephemeral writable scratch workspace, and never receives a provider credential or proxy variable.

`src/analysis-container.ts` makes the two mutually exclusive: a request that sets both `providerControlPlane` and `writableWorkspace` is refused before any container starts, and network mode follows `providerControlPlane` alone. A provider credential and a writable repository mount never share a container. An adapter that needs "just a little" network in compute, or a writable checkout next to the API key, is rejected.

Related rules:

- The provider SDK is the only network client in the control plane. The existing in-container runner (`src/engines/claude-review-runner.ts`) reads no `process.env` and contains no hand-written HTTP call; its configuration arrives through the launch contract. A new in-container runner is held to the same standard.
- Credentials follow a strict two-tier boundary: `forbiddenCredentialValues` on the networked control plane carries GitHub and coordinator secrets (because the provider control plane intentionally receives its own credential via `allowedEnvironmentNames` or a mounted credential home), whereas provider API keys and gateway tokens are added to `computeForbiddenCredentialValues` (compute containers), broker tool-argument/result filtering, and output/log scrubbing (`src/serve.ts`, `src/analysis-container.ts`). `executeEngine` separately rejects any prepared request that contains a credential.
- `src/engines/fixture-engine.ts` stays pure. It never reads `process.env`, opens a network connection, or touches a credential. Do not route a new provider's tests through it in a way that breaks this, and do not use it as a template for a networked adapter.
- Concrete subscription engine modules (`src/engines/codex-subscription-engine.ts`, `src/engines/claude-subscription-engine.ts`) are referenced only by `src/serve.ts`, `src/operator.ts`, and files under `src/engines/` (including `src/engines/local-review-engine.ts`, which `src/review-local.ts` uses). `src/architecture.test.ts` enforces that neutral boundary (`"coordinator core depends on the provider-neutral adapter boundary"`); add your new concrete engine module to that assertion.

### 2.2 No Automatic Retry After Inference May Have Started

`CONSTITUTION.md` Principle 12 states that incomplete model reasoning is never resumed or automatically retried, and Principle 14 requires rare failures to end with an honest terminal outcome. HTTP SDKs commonly violate this by default: many retry a failed or timed-out request on their own, at which point the server may already have run — and billed — the first attempt.

- **Disable SDK-level retries.** Construct the client with retries off (`maxRetries: 0` in SDKs that use that option name, such as `@anthropic-ai/sdk`). Do not add a retry loop of your own around the inference call.
- **Timeouts are terminal.** `executeEngine` enforces `budgets.deadlineAtMs` and aborts through the `AbortSignal`. Honor the signal, and surface a timeout as an `EngineExecutionError`, not as a second request.
- **Report usage and retryability honestly.** Explicit zero usage gates *two* mechanisms: router pre-inference failover (one switch to another configured provider) and coordinator durable attempt retry (`retryReasonCode` / `durableRetryAllowedForAttempt` in `src/coordinator.ts` for retryable failure codes `rate_limited`, `transient_capacity`, `provider_unavailable`, and `process_failed` when `durableRetryAllowed` is `true`, its default). `isZeroMeasuredUsage` (`src/engines/contract.ts`) requires `measuredUsage !== null` with `weightedTokens === 0`, `toolCalls === 0`, `costMicrounits === 0`, `cacheWriteInputTokens === 0` (must be present and `0`), and `(cacheReadInputTokens ?? 0) === 0` (either measured by the provider or established by the adapter when pre-inference setup, such as Codex's bootstrap login in `src/engines/codex-agentic-review.ts`, fails before any model process or turn starts). Unknown usage is `measuredUsage: null`, which is never treated as zero, and if an adapter must forbid coordinator re-execution even at zero usage, set `durableRetryAllowed: false` on `EngineExecutionError`. Never report zero because a request "probably" did not start.

### 2.3 Structured Output Only

Model prose is never a machine contract. `EngineAdapterResult.rawOutput` must come solely from schema-constrained provider channels and typed tool arguments, with zero prose scraping:

- For PR reviews driven by `runAgenticReview`, the shared runner builds `EngineAdapterResult.rawOutput` deterministically from the terminal completion fields plus typed `submit_finding` calls (`src/engines/agentic-review-runner.ts`), rather than letting a provider return an unstructured string.
- Inside an `AgenticTurnDriver`, providers receive strict structured schemas on their native channel (for example, Claude's `StructuredOutput` and typed MCP tools; Codex's `outputSchema` on `turn/start` decoded strictly from schema-enforced `agentMessage.text` alongside typed `submit_finding` dynamic tools).
- No extracting JSON or YAML from free-form assistant prose, Markdown, or code fences; no brace matching, regexes, or "find the first `{`".
- No repairing output that fails the schema, no second model call asking it to fix its answer, and no prose fallback: missing or malformed structured output is `EngineExecutionError` (`invalid_output`).

If a provider cannot constrain output to a JSON Schema or deliver typed tool arguments, it cannot be a GROM adapter until it can.

### 2.4 Hosted Web (Review Invariant 21)

External web evidence has exactly one path: the provider's own hosted web capability, reported through structured events.

- **Native hosted web only.** The adapter enables the provider's built-in search and fetch tools. It does not implement a search client, an HTTP or DNS fetcher, a proxy, or a cache, and neither does the coordinator. A provider without native hosted web simply has no web evidence; that is an evidence gap, not a reason to build one.
- **Search is not evidence.** Report searches as `web_search` and page retrievals as `web_open` by calling the `observeHostedWeb` callback. That callback is the sole path to a `TrustedEvidenceObservation`. A search result snippet becomes citable only after a hosted open or fetch actually retrieved the page; pass `finalUrl` through when the provider supplies it.
- **Unrecognized web signals are journaled, not fatal.** For an unknown action type, an unparseable shape, or a known tool with a malformed payload, pass the raw provider payload as the tool-call `arguments` and a fixed GROM explanatory string as the `success: false` result content. The shared runner journals the event under `web_unsupported` with `argumentsDigest` over the full raw payload, `visibleArguments` holding sanitized, length-bounded top-level string fields (excluding nested objects and non-string payloads), and `responseDigest` over the explanatory text (`src/engines/agentic-review-runner.ts`, `src/engines/claude-agent-turn.ts`, `src/engines/codex-app-server-client.ts`). It must not pass through `observeHostedWeb`, so it can never become trusted evidence, and it must not throw: the turn continues.
- **The tool perimeter is still closed.** Journaling unknown *web actions* does not relax anything else. A provider that declares a tool GROM did not grant, or omits a structured signal the contract requires, is a technical failure.

### 2.5 No Caps, No Rewriting

An adapter does not limit findings, files, diff size, or tool calls, does not truncate model prose, and does not paraphrase it (Principle 10). Provider hard limits that genuinely cannot be avoided surface as an explicit technical failure.

## 3. Packaging and Licensing

Whether a provider can ship as a prebuilt image is decided by the licenses of what its image installs.

- **Inspect the exact pinned versions.** Check the license of the dependency at the version you pin *and* of its transitive dependencies, from the installed tree rather than from memory or a registry summary. Licenses change between versions.
- **Permissive dependencies may ship.** A provider whose runtime dependencies are under permissive licenses such as Apache-2.0 or MIT can be published to GHCR, provided each is attributed in [`NOTICE`](../NOTICE) and the image is added to `.github/workflows/release-images.yml`, which attaches an SBOM and provenance attestation to every published image. The SBOM is the check that what ships matches what `NOTICE` claims.
- **Proprietary runtime SDKs stay local.** A dependency under proprietary or otherwise non-redistributable terms, such as `@anthropic-ai/claude-agent-sdk`, is never published in a GROM image. A provider that needs one is opt-in: operators build its image themselves, as with `docker/claude.Dockerfile` and `compose.claude.yaml`, and `NOTICE` says so explicitly.
- **Keep the supply-chain policy.** Base images are pinned by digest and dependencies by exact version, each provider image has its own lockfile under `docker/<provider>/`, and `npm ci` runs without lifecycle scripts. Do not weaken any of these to make a provider build.

If the adapter's code runs inside the provider container, its modules must be copied into that image's Dockerfile and be reachable from a declared entry point; `src/architecture.test.ts` rejects source modules that no executable or test root reaches.

## 4. Verification Checklist

A provider pull request is reviewable when all of the following hold.

**Tests written with the adapter** (`node:test`, co-located as `foo.test.ts`):

- [ ] Control plane and compute stay separate: the adapter requests a `providerControlPlane` container without a writable workspace, never builds the repository tool broker, passes credentials via the control plane's credential contract (`allowedEnvironmentNames` or mounted credential home), and keeps provider API/gateway secrets scrubbed from compute inputs, tool events, and logs.
- [ ] Typed output is enforced: missing, malformed, and schema-invalid structured output each end as `invalid_output`, and prose that happens to contain valid JSON is not accepted.
- [ ] Hosted web is normalized: recognized actions reach `observeHostedWeb`; unknown and malformed ones are journaled as `web_unsupported` with `success: false`, produce no observation, and do not fail the turn.
- [ ] Failures map to registered `EngineFailureCode` values with honest `measuredUsage`, including a pre-inference failure that reports measured zero and a post-inference failure that does not.
- [ ] No request is retried after inference may have started: SDK retries are off, timeouts fail terminally, and `durableRetryAllowed` / zero `measuredUsage` are set only when no inference occurred.
- [ ] `src/architecture.test.ts` is extended so its boundary assertions cover the new adapter files by name.
- [ ] Schema fixtures under `fixtures/` cover the new configuration shapes, valid and invalid.

**Local gates** (all must pass):

```sh
npm run agent:check && npm test && npm run lint && npm run format:check
npm run test:security-container
```

`npm run test:security-container` needs a running Docker daemon and is what proves the compute container is actually offline and credential-free.

**Live verification** (unit tests cannot show review quality):

- [ ] A real agentic run on the maintainer stand against a known change: `npm run stand -- <base> <head> --repo-root=<repo> --engine=<provider>` (see [`local-stand.md`](local-stand.md)).
- [ ] A `grom review-local <base> <head> --engine <provider>` run, confirming the shipped command resolves the provider, its credential, and its image end to end.
- [ ] The pull request description states which runs were made, on which models, and what they showed, including any hosted web behavior observed.

**Documentation:**

- [ ] [`providers.md`](providers.md) describes the provider's image, models, credential modes, and hosted web support.
- [ ] [`configuration.md`](configuration.md) and `deploy/reference/` cover the new configuration and environment variables.
- [ ] [`NOTICE`](../NOTICE) attributes the new dependencies and states whether the image is published.
- [ ] `CHANGELOG.md` has an entry under `[Unreleased]`.
