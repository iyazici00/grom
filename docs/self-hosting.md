# Self-Hosting Guide

This guide walks through setting up GROM from the released container images to your first live GitHub pull request review. The host needs Docker only: no repository clone and no Node.js.

> **Release images start with `0.17.0`.** From `0.17.0` on, each GitHub Release publishes the coordinator and Codex provider images to GHCR and lists their pinned `sha256` digests in its notes. The current release, `0.16.0`, predates that workflow and has no GHCR images. Until `0.17.0` is published, and for any unreleased checkout, build the images first as described in [Building from Source (or Pre-Release Checkout)](#building-from-source-or-pre-release-checkout) and use `grom:local` wherever this guide names `ghcr.io/onecraft-ai/grom@sha256:<digest>`.

## Prerequisites

- **OS:** Linux host (Docker Engine / Docker Compose v2)
- **Node.js:** not needed to run GROM; `24.x` (`>=24.18.1 <25`) only for developing from a source checkout (see [`CONTRIBUTING.md`](../CONTRIBUTING.md))
- **Public HTTPS endpoint:** Reverse proxy (Caddy, Nginx, or Cloudflare Tunnel) forwarding `POST /webhooks/github` to `127.0.0.1:8787`
- **Provider credentials:** An OpenAI API key (Codex) and/or an Anthropic API key (Claude). Subscription homes and the Claude gateway remain supported alternatives (see [`providers.md`](providers.md)).

## 1. Create the GitHub App

In your GitHub organization or personal account settings (**Developer settings → GitHub Apps → New GitHub App**):

1. **Webhook URL:** `https://your-domain.example/webhooks/github`
2. **Webhook secret:** Generate a strong random secret (`openssl rand -hex 32`).
3. **Repository permissions:**
   - **Issues:** Read & write
   - **Pull requests:** Read & write
   - **Checks:** Read & write
   - **Contents:** Read & write *(required by GitHub exclusively so GROM can resolve its own inline review threads via `resolveReviewThread`; analysis tokens stay `contents: read`)*
   - **Metadata:** Read-only
   - *(Optional)* **Organization Projects:** Read & write (only if using ProjectV2 `Size` recommendations)
4. **Subscribe to events:**
   - `Issues`
   - `Issue comment`
   - `Pull request`
   - `Sub-issues`
   - `Issue dependencies`
   - *(Do NOT subscribe to `Push` — new PR commits arrive via `pull_request.synchronize`.)*
5. Generate and download the **Private Key (`.pem`)**, note the **App ID**, install the App on your target repositories, and note the **Installation ID** and numeric **Repository ID**(s).

## 2. Initialize the Deployment Directory

Create the instance directory owned by the operating user, then run `init` from the released coordinator image with that directory mounted at `/out` (or copy [`deploy/reference/`](../deploy/reference/README.md) from the repository instead). Copy the pinned reference `ghcr.io/onecraft-ai/grom@sha256:<digest>` from the notes of the [GitHub Release](https://github.com/onecraft-ai/grom/releases); the same image is also tagged `ghcr.io/onecraft-ai/grom:<version>` (for example `:0.17.0` for release `v0.17.0`), but only the digest is immutable:

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/grom
docker run --rm --user "$(id -u):$(id -g)" \
  -v /srv/grom:/out \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path /srv/grom/data
```

`init` writes `config/grom.yaml`, `config/repositories.json`, `.env.example`, `compose.yaml`, and `compose.claude.yaml`, creates `config/`, `secrets/`, and `data/{codex-home,claude-home,backups,logs}`, and never overwrites existing files. Inside the container it sees the directory only as `/out`, so `--host-state-path` supplies the host path of `data/`: `.env.example` gets `GROM_HOST_STATE_PATH=/srv/grom/data` plus the database, log, and provider-home paths derived from it.

The state path is written unquoted into `.env` and mounted with the short `source:target` syntax, so it must be an absolute path free of whitespace, control characters, and `$ : , ' " \ #`. `init` refuses any other path before creating anything; the same rule applies to `<directory>/data` when `init` runs without `--host-state-path`.

Set strict host permissions so only the coordinator user owns secrets and state:

```sh
cd /srv/grom
cp .env.example .env
chmod 0700 config secrets data data/codex-home data/claude-home data/backups data/logs
chmod 0600 .env config/repositories.json
```

`data/codex-home` and `data/claude-home` stay empty unless a provider uses `credential: subscription`.

Place your GitHub App `.pem` key at `./secrets/github-app.pem` and webhook secret at `./secrets/github-webhook-secret` with mode `0600`.

> **Important:** `GROM_HOST_STATE_PATH` must be identical inside and outside the coordinator container (e.g. `/srv/grom/data:/srv/grom/data` or `/srv/grom/state:/srv/grom/state`), because the coordinator mounts snapshots and auth directories into sibling Docker containers using host paths.

## 3. Pull the Container Images

Starting with `0.17.0`, each release publishes two multi-arch images (`linux/amd64`, `linux/arm64`) to GHCR, each with an SBOM and provenance attestations: the coordinator `ghcr.io/onecraft-ai/grom` and the Codex provider `ghcr.io/onecraft-ai/grom-codex` (if using Codex; it also executes compute runs when Codex is selected). The GitHub Release notes of the version list both pinned digests. Pull them explicitly: the coordinator starts provider and compute containers with `--pull never`, so these images must already be present on the host.

```sh
docker pull ghcr.io/onecraft-ai/grom@sha256:<digest>
docker pull ghcr.io/onecraft-ai/grom-codex@sha256:<digest>
```

Optionally verify the provenance attestations with the GitHub CLI:

```sh
gh attestation verify oci://ghcr.io/onecraft-ai/grom@sha256:<digest> --repo onecraft-ai/grom
gh attestation verify oci://ghcr.io/onecraft-ai/grom-codex@sha256:<digest> --repo onecraft-ai/grom
```

### Claude Provider Image (local build)

GROM does not distribute a Claude provider image: `docker/claude.Dockerfile` installs `@anthropic-ai/claude-agent-sdk`, which Anthropic distributes under proprietary terms (see [`NOTICE`](../NOTICE)). If you use Claude, build the image on the host with the `compose.claude.yaml` generated by `init`. `GROM_CLAUDE_CONTEXT` has no default: set it to the pinned Git URL of the release source commit (named in the Release notes) or to an absolute path to a local GROM checkout.

```sh
cd /srv/grom
GROM_CLAUDE_CONTEXT=https://github.com/onecraft-ai/grom.git#<40-char-sha> \
  docker compose -f compose.claude.yaml --profile claude build claude-image
docker image inspect --format '{{.Id}}' grom-claude:0.16.0
```

The build tags `grom-claude:0.16.0`; pin the printed `sha256:...` image ID in `GROM_CLAUDE_IMAGE`. The Claude image also executes compute runs when Claude is selected.

### Building from Source (or Pre-Release Checkout)

Until `0.17.0` is published, and for forks, air-gapped hosts, or any unreleased commit, build every image from a GROM checkout instead (Docker and Git only; the Dockerfiles are multi-stage):

```sh
git clone https://github.com/onecraft-ai/grom.git
cd grom

# 1. Coordinator image
docker build -t grom:local .

# 2. Codex provider image (if using Codex)
docker build -f docker/codex.Dockerfile -t grom-codex:local .

# 3. Claude provider image (if using Claude)
docker build -f docker/claude.Dockerfile -t grom-claude:0.16.0 .
```

Run `init` from the local coordinator image and set `GROM_IMAGE=grom:local` in `.env`:

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/grom
docker run --rm --user "$(id -u):$(id -g)" \
  -v /srv/grom:/out \
  grom:local \
  init --directory /out --host-state-path /srv/grom/data
```

List the provider image IDs to pin in `.env`:

```sh
docker images --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep '^grom-'
```

Use the full `sha256:...` value (or `<repo>@sha256:...`) for `GROM_CODEX_IMAGE` / `GROM_CLAUDE_IMAGE`; provider images are never accepted by tag.

## 4. Configure `.env` and `config/repositories.json`

`init` already filled `GROM_HOST_STATE_PATH`, `GROM_DATABASE_PATH`, and `GROM_LOG_DIRECTORY` from `--host-state-path`. In `.env`, fill:
- `GROM_UID=$(id -u)`, `GROM_GID=$(id -g)`
- `DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)` (Linux)
- `GROM_GITHUB_APP_ID`
- `OPENAI_API_KEY` for Codex and, once Claude is enabled, `ANTHROPIC_API_KEY` (the generated `config/grom.yaml` sets `credential: api_key` for both providers). Keep `.env` at mode `0600` and never commit it; the provider bills API-key usage per token.
- `GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:...` from the Release notes, or `grom:local` when built from source (required: the generated `compose.yaml` has no default image and refuses to start while it is empty)
- `GROM_CODEX_IMAGE=ghcr.io/onecraft-ai/grom-codex@sha256:...` (a digest reference; tags are rejected. Comment out the Codex variables if running Claude-only)
- `GROM_CLAUDE_IMAGE=sha256:...`, the local image ID of `grom-claude:0.16.0` (optional; leave commented if running Codex-only)
- `GROM_CODEX_HOME` / `GROM_CLAUDE_HOME` only for a provider switched to `credential: subscription`, or `ANTHROPIC_BASE_URL` plus `ANTHROPIC_AUTH_TOKEN` for Claude `credential: gateway`

In `config/repositories.json`, register 1–100 repositories:

```json
{
  "version": 1,
  "repositories": [
    {
      "installationId": "12345678",
      "repositoryId": "987654321",
      "owner": "your-org",
      "name": "your-repo"
    }
  ]
}
```

## 5. Validate, Start & Verify

Run configuration checks in one-shot containers before starting the daemon (note: the Compose service is named `grom` when generated by `grom init`, or `coordinator` when copying `deploy/reference/compose.yaml`):

```sh
docker compose run --rm --no-deps grom validate
docker compose run --rm --no-deps grom explain-config
docker compose up -d
curl --fail http://127.0.0.1:8787/healthz
docker compose run --rm --no-deps grom doctor
```

A healthy `doctor` check confirms:
- GitHub App identity and required installation permissions (`issues:write`, `pull_requests:write`, `checks:write`, `contents:write`, `metadata:read`)
- Repository authority and default branch resolution
- SQLite quick check and zero foreign-key violations
- Enabled provider image availability and auth/quota status; for `credential: api_key`, only that the provider CLI inside the image loaded the key (`verification: "local_configuration"`, `authenticated: null`), not that the key is valid or has credit or model access

Open a test PR in a registered repository: GROM should react with `👀` (when `acknowledgementReaction: eyes`), publish a Review and `grom/review` Check on the exact head SHA, and update them on a subsequent push.

## 6. Operations, Backups & Troubleshooting

- **Reports:** `docker compose run --rm --no-deps grom report --since 7d --format markdown` (or `--format json --refresh-feedback`)
- **Run diagnostics:** `docker compose run --rm --no-deps grom support-bundle --run <run-id>`
- **Backups:** `docker compose run --rm --no-deps grom backup --output /srv/grom/data/backups/grom-$(date +%Y%m%d).sqlite`
- **Restore check:** `docker compose run --rm --no-deps grom restore --input <backup> --database /srv/grom/data/restore-check.sqlite` (never overwrites a live DB)
- **Logs:** `docker compose logs --no-color --since 1h` or `jq -R 'fromjson? // empty' /srv/grom/data/logs/grom.jsonl`
- **Graceful upgrades:** Wait until `report --since 24h --format json | jq -e '.runs.active == 0'` before running `docker compose stop`, since interrupting an in-flight run marks it `cancelled` (`shutdown`).
