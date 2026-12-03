# Engine Providers & Routing

GROM runs inference behind a single provider-neutral `EngineAdapter` boundary (`src/engines/contract.ts`). **Codex** and **Claude** receive identical repository tools, completion challenges, and quality instructions, and satisfy the same canonical output contracts (`review.v5`, `issue-analysis.v1`, `issue-specification.v2`).

Neither provider is mandatory: you can run Codex-only, Claude-only, or both side by side.

To add another provider, see [`contributing-providers.md`](contributing-providers.md); planned provider directions are listed in [`ROADMAP.md`](../ROADMAP.md).

## Supported Providers

### 1. Codex (`docker/codex.Dockerfile`)
- **Image:** Prebuilt multi-arch image `ghcr.io/onecraft-ai/grom-codex`, built from `docker/codex.Dockerfile`. Pin it by the digest listed in the GitHub Release notes and `docker pull` it explicitly (see [`self-hosting.md`](self-hosting.md#3-pull-the-container-images)).
- **Default models:** `gpt-6.2-sol` (`triage`, `specification`, `review`), effort `high`
- **Runtime:** `@openai/codex` (`codex-cli 0.156.1`) via `codex app-server`
- **Hosted web:** Native live web search (`web_search: "live"`) normalized through structured provider events
- **Credential modes (`engine.providers.codex.credential`):**
  - **`api_key` (recommended):** Set `OPENAI_API_KEY` in the coordinator environment; `GROM_CODEX_HOME` is not needed. The Codex control-plane container logs in from the variable into an in-memory (tmpfs) Codex home, starts the app-server without the variable, disables the provider shell tool, and denies the model access to that home. `CODEX_HOME` and its `auth.json` stay in the container tmpfs and are never written into a host-mounted `codex-home`. The key still reaches host storage another way: Docker Engine persists each container's environment configuration, so treat the host Docker daemon state as containing secrets. The container's init wrapper also still holds the variable, so the boundary is that the model has no shell or file tool inside the control-plane container. ChatGPT quota is not readable in this mode, so the `quota.unreadable` invocation limits apply.
  - **`subscription` (default when omitted):** Mounts a pre-authenticated read/write `GROM_CODEX_HOME` (`codex-home`, mode `0700`); GROM reads the ChatGPT quota from it.

### 2. Claude (`docker/claude.Dockerfile`)
- **Image:** No prebuilt image is distributed, because the image installs the proprietary `@anthropic-ai/claude-agent-sdk` (see [`NOTICE`](../NOTICE)). Build it locally with `docker compose -f compose.claude.yaml --profile claude build claude-image` and pin the resulting image ID in `GROM_CLAUDE_IMAGE` (see [`self-hosting.md`](self-hosting.md#claude-provider-image-local-build)).
- **Default models:** `claude-opus-5-5` (`triage`, `specification`, `review`), effort `high`
- **Runtime:** `@anthropic-ai/claude-agent-sdk` (`0.3.281`)
- **Hosted web:** Built-in `WebSearch` and `WebFetch` normalized into structured `web_search` / `web_open` observations
- **Quota:** Not readable in any mode, so the `quota.unreadable` invocation limits apply.
- **Credential modes (`engine.providers.claude.credential`):**
  - **`api_key` (recommended):** Set `ANTHROPIC_API_KEY` in the coordinator environment; neither `GROM_CLAUDE_HOME` nor `ANTHROPIC_BASE_URL` is needed.
  - **`gateway`:** Connects to an Anthropic-compatible gateway via `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_CUSTOM_HEADERS` in the coordinator environment. Supports custom TLS proxy CA via `GROM_CLAUDE_GATEWAY_CA`.
  - **`subscription` (default when omitted):** Uses a pre-authenticated `GROM_CLAUDE_HOME` directory (mode `0700`). Ensure your usage complies with Anthropic's terms for Claude Code and the Agent SDK.

## Credentials & Trust Boundary

`engine.providers.*.credential` is instance-owned: a repository `.grom/grom.yaml` that names a different value is rejected. `grom init` and `deploy/reference/grom.example.yaml` set `credential: api_key` explicitly for both providers.

- **Where keys live:** `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` belong in the coordinator environment (the `.env` file loaded by Compose, mode `0600`) and must never be committed. The provider bills API-key usage per token.
- **Provider control plane only:** In `api_key` and `gateway` modes, the credential variables and the optional outbound proxy variables `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy`, and `NODE_USE_ENV_PROXY` are passed through an environment allowlist to the networked provider control-plane container only.
- **Compute stays offline:** `repo_shell` compute containers (`--network none`) never receive provider keys or proxy variables. Key values are additionally rejected in tool arguments and scrubbed from logs.
- **Doctor checks:** For `credential: api_key`, `grom doctor` performs a local configuration check inside the provider image and never calls the OpenAI or Anthropic API: Codex's app-server reports an API-key account, and Claude's `auth status` reports the `ANTHROPIC_API_KEY` source. A passing check is reported as `verification: "local_configuration"` with `credentialConfigured: true` and `authenticated: null`; a failing one as `authenticated: false`. It shows that the provider CLI loaded the key, not that the key is valid, has credit, or can access the configured models.

## Single-Provider Configurations

### Codex-Only (Default)

Codex is enabled by default. With `credential: api_key` (as generated by `grom init`), provide `GROM_CODEX_IMAGE` and `OPENAI_API_KEY` in `.env`; with the credential omitted or set to `subscription`, provide `GROM_CODEX_IMAGE` and `GROM_CODEX_HOME` instead. Omit `GROM_CLAUDE_IMAGE`.

```yaml
version: 1

engine:
  providers:
    codex:
      enabled: true
      credential: api_key
```

### Claude-Only

Set `codex.enabled: false` and `claude.enabled: true` in `config/grom.yaml`:

```yaml
version: 1

engine:
  routing:
    mode: fixed
    provider: claude
  providers:
    codex:
      enabled: false
    claude:
      enabled: true
      credential: api_key
      models:
        triage: claude-opus-5-5
        specification: claude-opus-5-5
        review: claude-opus-5-5
```

In `.env`, leave the Codex variables unset and set `GROM_CLAUDE_IMAGE` plus `ANTHROPIC_API_KEY` (or the gateway variables for `credential: gateway`, or `GROM_CLAUDE_HOME` for `credential: subscription`).

## Dual-Provider Weighted Routing & Failover

```yaml
version: 1

engine:
  routing:
    mode: weighted
    weights: { codex: 50, claude: 50 }
    sticky:
      enabled: true # Pin each PR/issue to its first provider across rounds
      rebindWhenUnavailable: true
  fallback:
    enabled: true
    on:
      - rate_limited
      - transient_capacity
      - provider_unavailable
  providers:
    codex:
      enabled: true
      credential: api_key
    claude:
      enabled: true
      credential: api_key
```

### How Pre-Inference Failover Works
- **Zero-usage guarantee:** A run switches to the secondary provider **at most once** and **only** when the primary provider failed before starting inference with explicitly measured zero usage (`weightedTokens === 0`). A Codex API-key bootstrap that fails before the app-server starts is such a failure: it marks itself on stderr, so the same exit code from an app-server that died later is not mistaken for it.
- **Provenance integrity:** The published GitHub Review names only the provider that actually completed inference; routing switches remain in operator logs and SQLite (`inference.routing`).
- **Multi-pass union:** If `passes: 2` runs and one pass falls back to the secondary provider, the union keeps the largest group of passes completed by a single engine rather than mixing provenance across engines.
