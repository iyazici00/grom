# Reference Deployment Runbook

This directory provides a reference Docker Compose deployment for self-hosting GROM.

## Host Layout & Permissions

Use a dedicated host root (for example `/srv/grom`):

- `config/`, `secrets/`, and `state/` directories: mode `0700`
- `.env`, `config/repositories.json`, GitHub App private key (`.pem`), and webhook secret: mode `0600`. `.env` holds the provider API keys; never commit it.
- `GROM_HOST_STATE_PATH` must match inside and outside the coordinator container (for example `/srv/grom/state:/srv/grom/state`) because sibling analysis and provider containers mount snapshot and auth directories using the host path.

## Setup & Verification

1. Copy this directory to `/srv/grom`, create `config`, `secrets`, `state/backups`, and `state/logs` (plus `state/codex-home` / `state/claude-home` only for providers using `credential: subscription`).
2. Copy `.env.example` to `.env`, set `GROM_UID=$(id -u)`, `GROM_GID=$(id -g)`, `DOCKER_GID` (group ID of `/var/run/docker.sock`), `GROM_GITHUB_APP_ID`, pinned `GROM_IMAGE`, `GROM_CODEX_IMAGE`, and `GROM_CLAUDE_IMAGE`. `grom.example.yaml` enables both providers with `credential: api_key`, so also set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`. To use a subscription home instead, switch that provider to `credential: subscription` and set `GROM_CODEX_HOME` / `GROM_CLAUDE_HOME`; for an Anthropic-compatible gateway, switch Claude to `credential: gateway` and set `ANTHROPIC_BASE_URL` plus `ANTHROPIC_AUTH_TOKEN`. Disable an unused provider in `config/grom.yaml`.
3. Copy `grom.example.yaml` to `config/grom.yaml` and `repositories.example.json` to `config/repositories.json` (replace the `REPLACE` placeholders with your real numeric `installationId` and `repositoryId`); place the GitHub App private key and webhook secret at the paths declared in `.env`.
4. Validate and start:

```sh
docker compose run --rm --no-deps coordinator validate
docker compose up -d
curl --fail http://127.0.0.1:8787/healthz
docker compose run --rm --no-deps coordinator doctor
```

For `credential: api_key`, `doctor` checks inside each enabled provider image that the provider CLI loaded the key and reports `verification: "local_configuration"` with `authenticated: null`. It never calls the provider API, so it does not prove that a key is valid, has credit, or can access the configured models.

## Day-2 Operations

Always run administrative commands in one-shot containers instead of `docker compose exec`, so the configured entrypoint, UID/GID, and environment apply consistently:

```sh
curl --fail http://127.0.0.1:8787/healthz
docker compose run --rm --no-deps coordinator doctor
docker compose run --rm --no-deps coordinator explain-config
docker compose run --rm --no-deps coordinator report --since 7d --format markdown
docker compose run --rm --no-deps coordinator report --since 7d --format json --refresh-feedback
docker compose run --rm --no-deps coordinator support-bundle --run <run-id>
docker compose run --rm --no-deps coordinator backup --output /srv/grom/state/backups/grom-<timestamp>.sqlite
docker compose run --rm --no-deps coordinator restore --input /srv/grom/state/backups/<file>.sqlite --database /srv/grom/state/restore-check.sqlite
docker compose logs --no-color --since 1h coordinator | jq -R 'fromjson? // empty'
jq -R 'fromjson? // empty' /srv/grom/state/logs/grom.jsonl
```

### Graceful Upgrades & Config Changes

`docker compose stop coordinator` aborts any in-flight run as `cancelled` (`shutdown`) after the container stop grace period; interrupted runs are not automatically re-queued. Wait for zero active runs before upgrading or replacing `config/grom.yaml`:

```sh
until docker compose run --rm --no-deps coordinator report --since 24h --format json |
  jq -e '.runs.active == 0' > /dev/null; do sleep 30; done
docker compose stop coordinator
docker compose up -d
```

When tightening configuration schema keys for a new release, validate a staged config against the new image first (`-e GROM_CONFIG_PATH=/etc/grom/grom.yaml.next`), stop the coordinator, swap `config/grom.yaml`, and start again.

### Backups & Restore

`restore` always writes to a new database path and never overwrites a live database. To activate a restored copy, stop the coordinator, point `GROM_DATABASE_PATH` to the restored file, start the coordinator, and run `doctor`. Do not run an older coordinator image against a database migrated by a newer version; always take a backup before upgrading across schema migrations.
