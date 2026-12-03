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
    <a href="#5-minute-local-test-drive">Local Test-Drive</a> •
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

## 5-Minute Local Test-Drive

`grom review-local <base> <head>` runs one real exact-head agentic review of `merge-base(base, head)..head` in a local Git checkout and prints the result in your terminal. It needs no GitHub App, webhook, or database: GROM itself makes no GitHub API request, supplies no GitHub credential, and posts no comment. The provider's hosted web search and fetch stay available to the model as in any GROM review, without GitHub authentication. Only committed revisions are reviewed; uncommitted changes are ignored. A local run has no pull request description, linked issue, or discussion, so the review declares intent as missing, and a conclusion that depends on that intent comes back as `INSUFFICIENT_EVIDENCE` rather than a guess.

### Prerequisites

- **Docker.** GROM starts the provider and offline compute containers through the Docker daemon.
- **A provider credential:** `OPENAI_API_KEY` (Codex) or `ANTHROPIC_API_KEY` (Claude). A Codex subscription `auth.json` works as an alternative.
- **The images, present locally before the run.** Provider and compute containers start digest-pinned with `--pull never`: GROM resolves each image you name to its local image ID (`sha256:...`) and pulls an absent image only when you pass `--pull`.

GHCR images exist from `0.17.0` on (see the note under [Quick Start](#quick-start)). The current release, `0.16.0`, has none and predates this command, so until `0.17.0` is published, and for any unreleased checkout, build the coordinator and the Codex provider image from a GROM checkout. The commands below use these `:dev` tags:

```bash
docker build -t grom:dev .
docker build -t grom-codex:dev -f docker/codex.Dockerfile .
```

From `0.17.0` on, pull the release images instead and use `ghcr.io/onecraft-ai/grom:<version>` and `--image ghcr.io/onecraft-ai/grom-codex:<version>` wherever the commands below say `grom:dev` and `grom-codex:dev`:

```bash
docker pull ghcr.io/onecraft-ai/grom:<version>
docker pull ghcr.io/onecraft-ai/grom-codex:<version>   # or pass --pull to review-local
```

The Claude provider image is never published. Build `grom-claude:0.16.0` locally from a GROM checkout with the reference `compose.claude.yaml` (see [step 2](#2-pull-the-pinned-images)) and pass `--image grom-claude:0.16.0`:

```bash
GROM_CLAUDE_CONTEXT="$PWD" \
  docker compose -f deploy/reference/compose.claude.yaml --profile claude build claude-image
```

### Run from the Container (no Node.js on the host)

```bash
cd /path/to/your/repository
state="$(mktemp -d)"   # isolated scratch state, visible to Docker at the same path
docker_gid="$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
  --entrypoint stat grom:dev -c '%g' /var/run/docker.sock)"
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --group-add "$docker_gid" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD:/repo:ro" \
  -v "$state:$state" \
  -e GROM_HOST_STATE_PATH="$state" \
  -e OPENAI_API_KEY \
  grom:dev \
  review-local main HEAD --repo-root /repo \
  --image grom-codex:dev
rm -rf "$state"
```

- `-v "$PWD:/repo:ro"`: your checkout is only read. GROM copies the two revisions into its own snapshot and never writes to the repository. `$PWD` must be a primary Git checkout: in a linked `git worktree`, `.git` is a file pointing to a Git directory outside `/repo`, which the container cannot see.
- `-v "$state:$state"` with `GROM_HOST_STATE_PATH`: the coordinator starts sibling provider and compute containers through the Docker socket, and they bind-mount the snapshot by host path, so the scratch directory must have the same path on the host and in the container. Use an isolated directory, never the state directory of a running GROM instance. Everything the run creates there is removed when it ends.
- `--user`: the snapshot and the read of your checkout happen as you. Git refuses to read a repository owned by another user.
- `--group-add "$docker_gid"`: lets that user reach the Docker socket. The group is read from inside a container because that is where the coordinator opens the socket; on macOS (OrbStack, Docker Desktop) the host path is a link to a per-user socket, so `stat` on the host reports a different owner.
- `-v /var/run/docker.sock:/var/run/docker.sock`: gives the container control of the host Docker daemon. This is the same trust the Compose deployment already requires.

Claude with an API key: replace `-e OPENAI_API_KEY` with `-e ANTHROPIC_API_KEY` and use `--image grom-claude:0.16.0` (the image is built locally and never pulled).

Codex with a ChatGPT subscription: replace `-e OPENAI_API_KEY` with the two lines below and add `--engine codex --credential subscription` after `review-local main HEAD`. Only `auth.json` is copied into the isolated state. Because ChatGPT refresh tokens are single-use, `review-local` writes a rotated token back to the mounted `auth.json` on exit before deleting the temporary copy (keep the mount read-write without `:ro`, or use a dedicated `auth.json` / `OPENAI_API_KEY`). A subscription may not offer the default review model: when the run fails with `The '<model>' model is not supported when using Codex with a ChatGPT account`, pass a model your plan lists, for example `--model gpt-6-sol`.

```bash
  -v "$HOME/.codex/auth.json:/codex/auth.json" \
  -e CODEX_HOME=/codex \
```

### Run from a Source Checkout

With Node.js 24 on the host, from a GROM checkout:

```bash
npm ci && npm run build
node dist/cli.js review-local <base> <head> --repo-root <path> --image grom-codex:dev
```

GROM invokes only a trusted Docker CLI at `/usr/local/bin/docker`: on Linux it must be a root-owned, non-writable regular file, and on macOS only the signed OrbStack entry is accepted. With any other setup (for example Docker Desktop on macOS), use the container run above.

### Options, Exit Codes, and Output

Flags accept `--flag value` and `--flag=value`, in any position relative to `<base>` and `<head>`. `<base>` and `<head>` are any Git revisions (branch, tag, `HEAD~1`, SHA) of the repository.

| Flag | Default | Meaning |
| :--- | :--- | :--- |
| `--repo-root <path>` | current directory | Local Git repository to review |
| `--engine codex\|claude` | from the environment | Provider. Without the flag (API-key mode only): Codex when only `OPENAI_API_KEY` is set, Claude when only `ANTHROPIC_API_KEY` is set, an error when neither or both are set |
| `--credential api_key\|subscription\|gateway` | `api_key` | `api_key`: `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`. Codex `subscription`: `auth.json` in `$CODEX_HOME` or `~/.codex`. Claude `subscription`: the existing directory `GROM_CLAUDE_HOME`. Claude `gateway`: `ANTHROPIC_BASE_URL` plus `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` (optional `GROM_CLAUDE_GATEWAY_CA`). Codex has no `gateway`. `subscription` and `gateway` require `--engine` |
| `--model <id>` | `engine.providers.<provider>.models.review` | Model (built-in: `gpt-6.2-sol` / `claude-opus-5-5`) |
| `--effort medium\|high\|xhigh` | `engine.providers.<provider>.effort.review` | Reasoning effort (built-in: `high`) |
| `--config <path>` | built-in defaults | Instance configuration, the same YAML as `GROM_CONFIG_PATH` |
| `--format markdown\|json` | `markdown` | Output format on stdout |
| `--image <ref>` | `ghcr.io/onecraft-ai/grom-codex:<version>` / `grom-claude:<version>` | Provider image: tag, `<repo>@sha256:<digest>`, or `sha256:<image id>` |
| `--compute-image <ref>` | the provider image | Offline image for repository tools |
| `--pull` | off | Pull an image that is absent locally instead of failing |
| `--repository <owner/name>` | `local/repository` | Label in the review identity; never triggers a GitHub request |

Exit codes: `0` a review was produced, whatever its verdict; `1` technical failure (`review-local failed: <reason>` on stderr, nothing on stdout); `2` usage error (usage on stderr). Progress and diagnostics always go to stderr.

- **Markdown** (default): the same Review body GROM posts on a pull request, then an `Inline findings` section with each inline comment under its `path:line`, then a `Local run` footer with the verdict, reason codes, revision and merge base, provider, model, effort, and credential mode, image IDs, the tool-call breakdown, duration, tokens, cost shown as unmeasured, and the declared missing pull request context.
- **JSON** (`--format json`): exactly one JSON document on stdout with the keys `verdict`, `reasonCodes`, `repository`, `baseSha`, `headSha`, `mergeBaseSha`, `engine`, `usage`, `toolCalls`, `durationMs`, `passes`, `context`, `findings`, `suppressedFindings`, `inlineComments`, and `markdown` (the full Markdown text). Cost is not measured: `usage.costMicrounits` is `null` and `usage.costMeasured` is `false`. `findings` holds the findings that entered the verdict; `suppressedFindings` holds each quarantined one as `{ reason, finding }`, where `reason` is a policy-citation code or `rejected_candidate` for a finding whose typed location or evidence failed validation.

### What to Expect

- Each run executes exactly one review pass. When the configuration sets `review.passes` higher, the output says so instead of presenting one pass as a multi-pass result.
- The repository's exact-base `.grom/grom.yaml` and instruction files (`AGENTS.md`, `CLAUDE.md`, `.grom/sources.md`) apply exactly as in production.
- Time and token budgets come from the configuration (by default 30 minutes and 1,000,000 tokens).
- The review consumes real provider usage on your key or subscription.
- The verdict and findings are model output validated by the coordinator, not a CI gate.

## Quick Start

To try a review on your own repository before installing the GitHub App, see [5-Minute Local Test-Drive](#5-minute-local-test-drive).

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

To register the GitHub App in the same step instead of creating it by hand, run this in place of the `init` above (after the same `mkdir`). The browser runs on the host, so publish the callback port on loopback and let the server bind all interfaces inside the container:

```bash
docker run --rm --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:8788:8788 \
  -v "$PWD/grom-instance:/out" \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path "$PWD/grom-instance/data" \
  --github-app --bind-host 0.0.0.0 --port 8788 --public-port 8788 \
  --webhook-url https://grom.example.com/webhooks/github
```

Open the `http://127.0.0.1:8788/start/<token>` URL it prints (valid for this run only), confirm the App on GitHub, then install the App on your repositories from its **Install App** page (`<htmlUrl>/installations/new`). GROM writes the App key and webhook secret to `secrets/` and creates `.env` with `GROM_GITHUB_APP_ID` filled in. Running plain `init` again later is harmless: it never overwrites existing files. Options, the manual alternative, and the required permissions are in [`docs/self-hosting.md`](docs/self-hosting.md#1-create-the-github-app).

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
[ -e .env ] || cp .env.example .env   # keeps the .env created by --github-app
# Set OPENAI_API_KEY (Codex) and/or ANTHROPIC_API_KEY (Claude),
# GROM_UID=$(id -u), GROM_GID=$(id -g), DOCKER_GID, GROM_GITHUB_APP_ID (set by --github-app),
# GROM_CODEX_IMAGE=ghcr.io/onecraft-ai/grom-codex@sha256:<digest> (digest required),
# GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:<digest> (required: compose.yaml has no default image),
# uncomment GROM_CLAUDE_IMAGE=sha256:<image-id> if you built the Claude image,
# and, for a manually created App, place its private key & webhook secret in ./secrets/.
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  discover-repos --directory /out --output /out/config/repositories.json --force
docker compose up -d
```

`discover-repos` replaces the placeholder `config/repositories.json` with the repositories the App's installation can access, looked up with only the App ID and private key. Pass `--repo owner/name` to serve a subset (required above 100 repositories) and `--installation-id <id>` when the App has several installations; see [`docs/self-hosting.md`](docs/self-hosting.md#4-configure-env-and-configrepositoriesjson) for all options and the manual format.

The generated `config/grom.yaml` connects both providers with `credential: api_key` (Claude stays disabled until you set `enabled: true`). Keep `.env` at mode `0600` and never commit it. Subscription homes and an Anthropic-compatible gateway remain supported alternatives; see [`docs/providers.md`](docs/providers.md).

See [`docs/self-hosting.md`](docs/self-hosting.md) for GitHub App permissions, webhook events, manual App creation, reverse-proxy setup (`Caddyfile.fragment`), and image provenance verification.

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

Add `-p 127.0.0.1:8788:8788` and the `--github-app` options from step 1 to that `init` to register the App the same way. Then continue with step 3 from `cd grom-instance`, using `grom:local` for `discover-repos` and the local images in `.env`: `GROM_IMAGE=grom:local` and `GROM_CODEX_IMAGE=sha256:<image-id>`, the ID printed by the last command (provider images are accepted only by digest or image ID, never by tag). For the optional Claude image, set `GROM_CLAUDE_CONTEXT` to the absolute path of the `grom` checkout instead of the Git URL.

### 4. Verify with Operator Diagnostics

Run configuration and runtime checks against that same Compose project (`grom` in `grom init`, or `coordinator` in `deploy/reference/compose.yaml`):

```bash
docker compose run --rm --no-deps grom validate
docker compose run --rm --no-deps grom explain-config
docker compose run --rm --no-deps grom doctor
```

### 5. Evaluate Review Quality Locally

This is the maintainer stand for measuring review-quality changes against recorded or placeholder pull request context; to try a review on your own repository, use [`grom review-local`](#5-minute-local-test-drive) instead. From a GROM checkout with Node.js 24 (see [`CONTRIBUTING.md`](CONTRIBUTING.md)), verify deterministic source and context assembly first, or run full agentic reviews with digest-pinned stand images (`GROM_STAND_CODEX_IMAGE` / `GROM_STAND_CLAUDE_IMAGE` and `GROM_STAND_COMPUTE_IMAGE`):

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
| [`docs/contributing-providers.md`](docs/contributing-providers.md) | How to add a provider adapter: integration surface, invariants, and verification |
| [`docs/architecture.md`](docs/architecture.md) | Runtime pipeline, trust boundaries, SQLite outbox, and isolation |
| [`docs/product/review-invariants.md`](docs/product/review-invariants.md) | Behavioral PR review contract |
| [`docs/product/issue-flow.md`](docs/product/issue-flow.md) | Issue triage and specification workflow |
| [`docs/product/request-lifecycle.md`](docs/product/request-lifecycle.md) | End-to-end webhook, queue, execution, and publication lifecycle |
| [`docs/local-stand.md`](docs/local-stand.md) | Maintainer evaluation stand and how it differs from `grom review-local` |
| [`ROADMAP.md`](ROADMAP.md) | Directional priorities and constitutional non-goals |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes for `0.16.0` |

## Contributing & Governance

We welcome issues, bug reports, and pull requests! Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before opening a PR. [`ROADMAP.md`](ROADMAP.md) shows where the project is heading, and [`docs/contributing-providers.md`](docs/contributing-providers.md) explains how to add a provider adapter.

Contributors need Node.js 24. All commits require a Developer Certificate of Origin sign-off (`git commit -s`), and local changes must pass:

```bash
npm run agent:check && npm test && npm run lint && npm run format:check
```

## Security

If you discover a security vulnerability in GROM, please report it privately as described in [`SECURITY.md`](SECURITY.md) (`security@onecraft.ai`) rather than opening a public issue.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [`NOTICE`](NOTICE) for attribution details.
