# Changelog

All notable changes to GROM will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Direct API-key credentials for both providers:** `engine.providers.codex.credential: api_key` reads `OPENAI_API_KEY` and `engine.providers.claude.credential: api_key` reads `ANTHROPIC_API_KEY` from the coordinator environment, with no provider home (`GROM_CODEX_HOME` / `GROM_CLAUDE_HOME`) or gateway URL. The key reaches only the networked provider control-plane container, together with the optional `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy`, and `NODE_USE_ENV_PROXY` variables. Codex logs in from the variable into an in-memory Codex home, starts the app-server without the variable, disables the provider shell tool, and denies the model access to that home; its ChatGPT quota is not readable in this mode, so `quota.unreadable` limits apply.
- **Doctor API-key checks:** `grom doctor` verifies API-key authentication inside the Codex and Claude provider images. It does not prove that a key has credit or model access.
- **Local stand credential selection:** `GROM_STAND_CODEX_CREDENTIAL=api_key|subscription` and `GROM_STAND_CLAUDE_CREDENTIAL=api_key|gateway` (defaults unchanged).

### Changed
- `grom init` and `deploy/reference/` set `credential: api_key` for both providers and lead `.env.example` with `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`; subscription homes and the Claude gateway remain supported alternatives.
- **Separate forbidden-value lists:** provider control-plane containers forbid only GitHub/controller secrets, since provider keys and tokens are passed to them deliberately, while offline compute containers and tool arguments additionally forbid every provider key and token (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`).

## [0.16.0] - 2026-12-01

First public open-source release of **GROM (GitHub Review & Operations Manager)** under the Apache-2.0 license.

### Highlights
- **Repo-wide agentic PR review:** Investigates the complete exact-head repository using read-only `repo_read`, `repo_search`, `repo_diff`, and air-gapped `repo_shell` tools (`--network none`, ephemeral writable tmpfs scratch, zero credentials) plus an adversarial completion challenge before finalizing `review.v5`.
- **Two-stage Issue triage & specification:** Runs typed `issue-analysis.v1` and, when `ready_for_specification`, an independent `issue-specification.v2` verified against exact-base code.
- **Trust separation & exact provenance:** Enforces strict separation between authoritative exact-base policy (`.grom/grom.yaml` + instruction manifest) and untrusted exact-head code, discussion, and tool outputs; validates evidence `content_digest`s and quarantines uncited policy findings.
- **Multi-pass review & round-over-round delta:** Supports `review.passes` (1–4) with deterministic mechanical union, `Round #N` tracking, *What changed since the previous run* deltas, automatic GROM thread resolution on proven fixes, and `shadow` (`COMMENT`) vs `enforce` (`APPROVE`/`REQUEST_CHANGES`) publication modes.
- **Provider-neutral engine routing:** First-class support for both **Codex** (`gpt-6.2-sol` default) and **Claude** (`claude-opus-5-5` default), weighted routing, sticky subjects, and zero-usage pre-inference failover. Neither provider is mandatory when the other is configured alone.
- **Durable SQLite coordinator:** Idempotent webhook admission, coalescing debouncer, lease-fenced GitHub publication outbox, restart recovery, and operator CLI (`init`, `serve`, `validate`, `explain-config`, `doctor`, `report`, `support-bundle`, `backup`, `restore`).

### Breaking / Clean-Slate OSS Changes
- **Clean-slate baseline (no automatic upgrade path from pre-OSS builds):** `0.16.0` is the first public open-source baseline. Earlier pre-OSS SQLite databases using the pre-release migration chain and legacy `.grom/grom.yaml` `version: 2` configurations are not migrated automatically—initialize a fresh SQLite database and use `version: 1` configs.
- Consolidated database schema into a clean `migrations/0001_initial.sql` baseline.
- Unified configuration schema to `schemas/grom-config.v1.schema.json` (`version: 1`; dropped legacy `v1`→`v2` migration shims and deprecated fields).
- Standardized report schema to `schemas/grom-report.v1.schema.json` (`grom-report.v1`).
- Replaced internal reference deployment with `deploy/reference/` and added self-contained multi-stage `docker/claude.Dockerfile`.
