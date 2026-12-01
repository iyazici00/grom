# Changelog

All notable changes to GROM will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
