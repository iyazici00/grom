# Engine Providers & Routing

GROM runs inference behind a single provider-neutral `EngineAdapter` boundary (`src/engines/contract.ts`). **Codex** and **Claude** receive identical repository tools, typed output schemas (`review.v5`, `issue-analysis.v1`, `issue-specification.v2`), completion challenges, and quality instructions.

Neither provider is mandatory: you can run Codex-only, Claude-only, or both side by side.

## Supported Providers

### 1. Codex (`docker/codex.Dockerfile`)
- **Default models:** `gpt-6.2-sol` (`triage`, `specification`, `review`), effort `high`
- **Runtime:** `@openai/codex` (`codex-cli 0.156.1`) via `codex app-server`
- **Hosted web:** Native live web search (`web_search: "live"`) normalized through structured provider events
- **Credentials:** Mounted read/write `GROM_CODEX_HOME` (`codex-home`) with mode `0700`

### 2. Claude (`docker/claude.Dockerfile`)
- **Default models:** `claude-opus-5-5` (`triage`, `specification`, `review`), effort `high`
- **Runtime:** `@anthropic-ai/claude-agent-sdk` (`0.3.281`)
- **Hosted web:** Built-in `WebSearch` and `WebFetch` normalized into structured `web_search` / `web_open` observations
- **Credential modes (`engine.providers.claude.credential`):**
  - **`gateway` (recommended for self-hosting):** Connects to an Anthropic-compatible gateway via `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_CUSTOM_HEADERS` in the coordinator environment (passthrough restricted strictly to provider control-plane containers; proxy env vars `HTTPS_PROXY`, `HTTP_PROXY`, `NODE_USE_ENV_PROXY` are also forwarded when set). Supports custom TLS proxy CA via `GROM_CLAUDE_GATEWAY_CA`.
  - **`subscription`:** Uses a pre-authenticated `GROM_CLAUDE_HOME` directory (mode `0700`). Ensure your usage complies with Anthropic's terms for Claude Code and the Agent SDK.

## Single-Provider Configurations

### Codex-Only (Default)

No extra `engine:` block is needed—Codex is enabled by default. Provide `GROM_CODEX_IMAGE` and `GROM_CODEX_HOME` in `.env`, and omit `GROM_CLAUDE_IMAGE`.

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
      credential: gateway
      models:
        triage: claude-opus-5-5
        specification: claude-opus-5-5
        review: claude-opus-5-5
```

In `.env`, leave `GROM_CODEX_IMAGE` and `GROM_CODEX_HOME` unset and set `GROM_CLAUDE_IMAGE` (plus `ANTHROPIC_BASE_URL` / auth env vars or `GROM_CLAUDE_HOME`).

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
    claude:
      enabled: true
      credential: gateway
```

### How Pre-Inference Failover Works
- **Zero-usage guarantee:** A run switches to the secondary provider **at most once** and **only** when the primary provider failed before starting inference with explicitly measured zero usage (`weightedTokens === 0`).
- **Provenance integrity:** The published GitHub Review names only the provider that actually completed inference; routing switches remain in operator logs and SQLite (`inference.routing`).
- **Multi-pass union:** If `passes: 2` runs and one pass falls back to the secondary provider, the union keeps the largest group of passes completed by a single engine rather than mixing provenance across engines.
