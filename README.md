<div align="center">
  <img src="docs/assets/logo.svg" alt="GROM logo" width="84" height="84" />
  <h1>GROM</h1>
  <p><strong>GitHub Review &amp; Operations Manager</strong> — Self-hosted AI issue triage, specification, and agentic pull request review built natively on GitHub.</p>

  <p>
    <a href="https://github.com/onecraft-ai/grom/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/onecraft-ai/grom/ci.yml?branch=main&amp;style=flat-square&amp;label=CI" alt="CI status" /></a>
    <a href="https://github.com/onecraft-ai/grom/releases"><img src="https://img.shields.io/badge/version-0.16.0-0969DA?style=flat-square" alt="Version 0.16.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2DA44E?style=flat-square" alt="Apache-2.0 License" /></a>
    <img src="https://img.shields.io/badge/node-24-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node.js 24" />
    <img src="https://img.shields.io/badge/containers-Docker%20hardened-2496ED?style=flat-square&amp;logo=docker&amp;logoColor=white" alt="Docker hardened" />
    <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/DCO-required-6E40C9?style=flat-square" alt="DCO sign-off required" /></a>
  </p>

  <p>
    <a href="#quick-start">Quick Start</a> •
    <a href="#why-grom">Why GROM</a> •
    <a href="#architecture">Architecture</a> •
    <a href="#configuration">Configuration</a> •
    <a href="#documentation">Documentation</a> •
    <a href="SECURITY.md">Security</a>
  </p>
</div>

---

**GROM** is a self-hosted GitHub App that runs **issue triage**, **specification drafting**, and **agentic pull request review** inside isolated provider containers on your own infrastructure.

GitHub is the entire user interface — no external SaaS dashboard, no proprietary web portal, and no code leaving your host except to the AI provider you explicitly configure (**Claude** and/or **Codex**).

## Why GROM

Most automated review bots either run single-shot diff prompts with high false-positive rates or require sending your repository and credentials to a hosted third-party SaaS.

GROM is designed around strict engineering and security invariants codified in [`CONSTITUTION.md`](CONSTITUTION.md):

- **Your repository owns the policy.** Review rules, acceptance criteria, and conventions come from your repository's `AGENTS.md`, `CLAUDE.md`, `.grom/sources.md`, and `.grom/grom.yaml` — not hardcoded prompt opinions in GROM.
- **Evidence-first, agentic exploration.** Reviewers read the exact PR commit in a detached snapshot worktree with full codebase navigation — never raw diff guesswork, arbitrary candidate caps, or controller-paraphrased summaries.
- **Neutral multi-provider engine contract.** Configure **Claude** (`claude-opus-5-5`), **Codex** (`gpt-6.2-sol`), or both with fixed or weighted routing (`triage`, `specification`, `review`). Codex is enabled by default; for Claude-only setups set `engine.routing.provider: claude` and `engine.providers.codex.enabled: false` in `config/grom.yaml`.
- **Exact-head & delta-aware re-reviews.** Findings stay anchored to the exact commit SHA. When a PR updates, `/grom review` tracks resolved vs. remaining findings and prevents duplicate inline spam.
- **Container-isolated execution.** `repo_shell` compute runs in `--network none` containers with a read-only exact-head checkout, `--cap-drop=ALL`, `no-new-privileges`, `pids-limit`, bounded ephemeral tmpfs, and zero secrets. Provider control planes run on Docker `bridge` networks (supporting operator-configured `HTTPS_PROXY` allowlists) with secrets scrubbed from snapshots and outputs.
- **Crash-safe GitHub publication.** SQLite-backed durable outbox (`migrations/0001_initial.sql`) guarantees exactly-once delivery and honest terminal states without shadow schedulers.

## Visual Tour

### Pull Request Review Overview & Delta Tracking

Structured PR summary comment anchored to the exact commit SHA, with concise findings, severity assessment, and automatic delta tracking across follow-up pushes.

<p align="center">
  <img src="docs/assets/screenshots/pr-review-overview.png" alt="GROM PR review overview comment" width="880" />
</p>

<p align="center">
  <img src="docs/assets/screenshots/pr-rerun-delta.png" alt="GROM PR re-review delta tracking resolved vs remaining findings" width="880" />
</p>

### Inline Line-Anchored Findings

Actionable, codebase-verified inline review threads anchored to exact changed hunks with clear reproduction context and suggested remediation.

<p align="center">
  <img src="docs/assets/screenshots/pr-inline-finding.png" alt="GROM inline code review finding anchored to exact diff line" width="880" />
</p>

### Issue Triage & Specification Lifecycle

Label-driven or `/grom`-triggered issue triage and specification synthesis that checks repository context before drafting structured implementation specs.

<p align="center">
  <img src="docs/assets/screenshots/issue-triage-spec.png" alt="GROM issue triage and specification comment" width="880" />
</p>

## How GROM Compares

| Capability | GROM (Self-Hosted) | SaaS AI Review Bots | Raw CI Prompt Scripts |
| :--- | :---: | :---: | :---: |
| **100% self-hosted on your infra** | Yes | No | Yes |
| **GitHub as the sole UI (`/grom`, checks, inline reviews)** | Yes | Partial (web portal) | No |
| **Repo-owned review policy (`AGENTS.md`, `CLAUDE.md`)** | Yes | Limited | Manual |
| **Full codebase agentic exploration on exact commit** | Yes | Varies | Diff-only |
| **Provider neutral (Claude & Codex optional/configurable)** | Yes | Vendor-locked | Custom |
| **Hardened compute isolation (`--network none`) + proxy support** | Yes | Black-box | Host CI runner |
| **Durable SQLite outbox + exact-head SHA anchoring** | Yes | Managed | None |
| **Zero telemetry / Apache-2.0 open source** | Yes | Commercial | DIY |

## Architecture

```mermaid
flowchart LR
  GH["GitHub Webhooks\n(Issues, PRs, /grom comments)"] -->|HMAC-SHA256 verified| Core["GROM Coordinator\n(Node.js 24 + SQLite)"]
  Core -->|Exact-head detached snapshot| Snap["Ephemeral Workspace\n(Secrets scrubbed)"]
  Core -->|Stage & lease run| Engine["Neutral Engine Adapter"]
  Engine -->|Optional| Claude["Claude Container\n(Bridge net / optional HTTPS_PROXY)"]
  Engine -->|Optional| Codex["Codex Container\n(Bridge net / optional HTTPS_PROXY)"]
  Claude -->|Typed structured output| Core
  Codex -->|Typed structured output| Core
  Core -->|Outbox publication| GHOut["GitHub Checks,\nPR Reviews & Issue Comments"]
```

For full trust boundaries, threat assumptions, and container hardening guarantees, see [`docs/architecture.md`](docs/architecture.md) and [`SECURITY.md`](SECURITY.md).

## Quick Start

> **Release images start with `0.17.0`.** From `0.17.0` on, each GitHub Release publishes the coordinator `ghcr.io/onecraft-ai/grom` and the Codex provider `ghcr.io/onecraft-ai/grom-codex` to GHCR and lists their pinned `sha256` digests in its notes. The current release, `0.16.0`, predates that workflow and has no GHCR images. Until `0.17.0` is published, and for any unreleased checkout, follow [Building from Source (or Pre-Release Checkout)](#building-from-source-or-pre-release-checkout) in place of steps 1 and 2.

### 1. Scaffold an Instance Directory

The host needs only Docker Engine and Docker Compose v2. Copy the pinned coordinator reference `ghcr.io/onecraft-ai/grom@sha256:<digest>` from the notes of a [GitHub Release](https://github.com/onecraft-ai/grom/releases) (the same image is also tagged `ghcr.io/onecraft-ai/grom:<version>`, for example `:0.17.0` for release `v0.17.0`) and run `init` from it to generate a self-contained instance layout (`config/grom.yaml`, `config/repositories.json`, `.env.example`, `compose.yaml`, `compose.claude.yaml`, `data/`, and `secrets/`):

```bash
mkdir -p grom-instance
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/grom-instance:/out" \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path "$PWD/grom-instance/data"
```

Inside the container `init` sees the instance only as the bind mount `/out`, so `--host-state-path` tells it where `data/` lives on the Docker host. It is written to `GROM_HOST_STATE_PATH` in `.env.example`, together with the database, log, and provider-home paths derived from it. The path must be absolute and free of whitespace and of `$ : , ' " \ #`, which Compose would reinterpret in `.env` or in the bind mount; `init` refuses such a path before creating anything.

*(Alternatively, copy [`deploy/reference/`](deploy/reference/README.md), where the Compose service is named `coordinator`.)*

### 2. Pull the Pinned Images

The GitHub Release notes of each version list the pinned multi-arch references `ghcr.io/onecraft-ai/grom@sha256:<digest>` and `ghcr.io/onecraft-ai/grom-codex@sha256:<digest>`. Pull both explicitly: the coordinator starts provider and compute containers with `--pull never`, so nothing pulls the Codex image for you.

```bash
cd grom-instance
docker pull ghcr.io/onecraft-ai/grom@sha256:<digest>
docker pull ghcr.io/onecraft-ai/grom-codex@sha256:<digest>
```

The optional Claude provider image is the one image you build yourself: it installs the proprietary `@anthropic-ai/claude-agent-sdk`, so GROM does not distribute it (see [`NOTICE`](NOTICE)). Point `GROM_CLAUDE_CONTEXT` at the release commit (the Release notes give the exact SHA) or at an absolute path to a local checkout, build with the generated `compose.claude.yaml`, and keep the printed `sha256:...` image ID for `GROM_CLAUDE_IMAGE`:

```bash
GROM_CLAUDE_CONTEXT=https://github.com/onecraft-ai/grom.git#<40-char-sha> \
  docker compose -f compose.claude.yaml --profile claude build claude-image
docker image inspect --format '{{.Id}}' grom-claude:0.16.0
```

### 3. Configure & Start the Stack

```bash
cp .env.example .env
# Set OPENAI_API_KEY (Codex) and/or ANTHROPIC_API_KEY (Claude),
# GROM_UID=$(id -u), GROM_GID=$(id -g), DOCKER_GID, GROM_GITHUB_APP_ID,
# GROM_CODEX_IMAGE=ghcr.io/onecraft-ai/grom-codex@sha256:<digest> (digest required),
# GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:<digest> (required: compose.yaml has no default image),
# uncomment GROM_CLAUDE_IMAGE=sha256:<image-id> if you built the Claude image,
# place GitHub App private key & webhook secret in ./secrets/,
# and replace REPLACE IDs in config/repositories.json.
docker compose up -d
```

The generated `config/grom.yaml` connects both providers with `credential: api_key` (Claude stays disabled until you set `enabled: true`). Keep `.env` at mode `0600` and never commit it. Subscription homes and an Anthropic-compatible gateway remain supported alternatives; see [`docs/providers.md`](docs/providers.md).

See [`docs/self-hosting.md`](docs/self-hosting.md) for GitHub App permissions, webhook events, reverse-proxy setup (`Caddyfile.fragment`), and image provenance verification.

### Building from Source (or Pre-Release Checkout)

Use this path until `0.17.0` is published, and for forks, air-gapped hosts, or any unreleased commit. It needs only Docker and Git (the Dockerfiles are multi-stage, so no Node.js on the host) and replaces steps 1 and 2:

```bash
git clone https://github.com/onecraft-ai/grom.git
docker build -t grom:local grom
docker build -f grom/docker/codex.Dockerfile -t grom-codex:local grom
mkdir -p grom-instance
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/grom-instance:/out" \
  grom:local \
  init --directory /out --host-state-path "$PWD/grom-instance/data"
docker image inspect --format '{{.Id}}' grom-codex:local
```

Then continue with step 3 from `cd grom-instance`, using the local images in `.env`: `GROM_IMAGE=grom:local` and `GROM_CODEX_IMAGE=sha256:<image-id>`, the ID printed by the last command (provider images are accepted only by digest or image ID, never by tag). For the optional Claude image, set `GROM_CLAUDE_CONTEXT` to the absolute path of the `grom` checkout instead of the Git URL.

### 4. Verify with Operator Diagnostics

Run configuration and runtime checks against that same Compose project (`grom` in `grom init`, or `coordinator` in `deploy/reference/compose.yaml`):

```bash
docker compose run --rm --no-deps grom validate
docker compose run --rm --no-deps grom explain-config
docker compose run --rm --no-deps grom doctor
```

### 5. Evaluate Review Quality Locally

From a GROM checkout with Node.js 24 (see [`CONTRIBUTING.md`](CONTRIBUTING.md)), verify deterministic source and context assembly first, or run full agentic reviews with digest-pinned stand images (`GROM_STAND_CODEX_IMAGE` / `GROM_STAND_CLAUDE_IMAGE` and `GROM_STAND_COMPUTE_IMAGE`):

```bash
npm run stand -- <base-sha> <head-sha> --repo-root=/path/to/repo --stage=source
npm run stand -- <base-sha> <head-sha> --repo-root=/path/to/repo --stage=context
```

See [`docs/local-stand.md`](docs/local-stand.md).

## Configuration

Instance operators configure providers, credentials, routing, and defaults in **`config/grom.yaml`** (see [`deploy/reference/grom.example.yaml`](deploy/reference/grom.example.yaml) and [`docs/providers.md`](docs/providers.md)).

Repositories customize review behavior and output preferences within instance bounds via **`.grom/grom.yaml`** on the base branch (validated strictly against [`schemas/grom-config.v1.schema.json`](schemas/grom-config.v1.schema.json)):

```yaml
version: 1

output:
  language: en # en | ru | auto
  visualStyle: expressive # expressive | restrained

review:
  passes: 2
  publicationMode: shadow # shadow | enforce
  sections:
    status: true
    context: true
    delta: true
```

Refer to [`docs/configuration.md`](docs/configuration.md) and [`docs/providers.md`](docs/providers.md) for all schema fields, instance-level `engine:` routing examples, and provider requirements.

## Slash Commands

Control GROM directly from GitHub issue and PR comments (alongside automatic GitHub webhook event handling):

| Command | Context | Action |
| :--- | :--- | :--- |
| `/grom review` | Pull Request | Trigger an agentic code review on the current head SHA |
| `/grom triage` | Issue | Run issue triage analysis and draft an implementation specification if `ready_for_specification` |

## Documentation

| Document | Purpose |
| :--- | :--- |
| [`CONSTITUTION.md`](CONSTITUTION.md) | Highest-authority engineering, safety, and honesty principles |
| [`docs/self-hosting.md`](docs/self-hosting.md) | End-to-end Docker deployment, GitHub App setup, and operations |
| [`docs/configuration.md`](docs/configuration.md) | `.grom/grom.yaml`, repository registry, and environment variables |
| [`docs/providers.md`](docs/providers.md) | Claude and Codex container engines, models, and auth modes |
| [`docs/architecture.md`](docs/architecture.md) | Runtime pipeline, trust boundaries, SQLite outbox, and isolation |
| [`docs/product/review-invariants.md`](docs/product/review-invariants.md) | Behavioral PR review contract |
| [`docs/product/issue-flow.md`](docs/product/issue-flow.md) | Issue triage and specification workflow |
| [`docs/product/request-lifecycle.md`](docs/product/request-lifecycle.md) | End-to-end webhook, queue, execution, and publication lifecycle |
| [`docs/local-stand.md`](docs/local-stand.md) | Local agentic evaluation stand guide |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes for `0.16.0` |

## Contributing & Governance

We welcome issues, bug reports, and pull requests! Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before opening a PR.

Contributors need Node.js 24. All commits require a Developer Certificate of Origin sign-off (`git commit -s`), and local changes must pass:

```bash
npm run agent:check && npm test && npm run lint && npm run format:check
```

## Security

If you discover a security vulnerability in GROM, please report it privately as described in [`SECURITY.md`](SECURITY.md) (`security@onecraft.ai`) rather than opening a public issue.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [`NOTICE`](NOTICE) for attribution details.
