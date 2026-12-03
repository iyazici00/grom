# Contributing to GROM

Thank you for considering a contribution to GROM! Please read [`CONSTITUTION.md`](CONSTITUTION.md) and [`AGENTS.md`](AGENTS.md) before making substantial changes.

## Where to Start

- [`ROADMAP.md`](ROADMAP.md) lists the directions GROM is growing in and the non-goals that a contribution must not cross.
- [`docs/contributing-providers.md`](docs/contributing-providers.md) is the guide for adding an inference provider adapter: the integration surface, the invariants, and the verification checklist.

## Developer Certificate of Origin (DCO)

Every commit **must** include a `Signed-off-by` trailer certifying the [Developer Certificate of Origin](https://developercertificate.org/):

```sh
git commit -s -m "Describe the observable behavior change"
```

Pull requests without DCO sign-off on all commits cannot be merged.

## Development Setup

- **Node.js:** `24.x` (`>=24.18.1 <25`, see `.mise.toml` and `package.json`)
- **Docker:** Required for `npm run test:security-container` and `npm run stand`
- **Package manager:** `npm` (`npm ci` installs exact pinned dependencies without running lifecycle scripts)

```sh
npm ci
npm run agent:check
npm test
npm run lint
npm run format:check
```

### Container Sandbox Acceptance Tests

If Docker is running locally, verify the air-gapped compute container boundary:

```sh
npm run test:security-container
```

## Coding Conventions

- **English everywhere:** Source code, comments, tests, documentation, commit messages, and PRs use English (except explicit `ru` output localization strings and their tests).
- **Flat `src/` structure:** Only `src/engines/` and `src/storage/` subdirectories exist as architectural boundaries. No barrel files (`index.ts`) and no `export default`. Co-locate unit tests (`foo.ts` and `foo.test.ts`).
- **Strict TypeScript & Biome:** Relative imports must include `.js`, type-only imports use `import type`, and `any`, `@ts-ignore`, and `biome-ignore` are disallowed in runtime code. Formatting uses Biome (2-space indent, 100-char width).
- **Executable architectural invariants:** `src/architecture.test.ts` enforces boundaries (SQLite isolation, single log sink, neutral engine boundary, zero private leaks, and zero stray Cyrillic).
- **Closed schemas & append-only migrations:** Schemas in `schemas/*.schema.json` set `additionalProperties: false`. SQLite migrations in `migrations/` are append-only from the `0.16.0` baseline (`0001_initial.sql`) forward; never alter an already-released migration.
- **No model prose parsing:** Structured outputs come strictly from provider structured output channels or typed tool arguments—never parse JSON/YAML from Markdown or free-form text.

## CI Pipeline

Every PR runs `.github/workflows/ci.yml`:

1. `agent-contract` — runs `npm run agent:check` (fast dependency-free check)
2. `smoke (1/2)` & `smoke (2/2)` — builds with `tsc`, runs sharded `node --test`, Biome lint/format checks, `npm audit --omit=dev --audit-level=high`, and CLI binary smoke (`npm link && grom --help`)
3. `security-container` — proves compute container isolation (`npm run test:security-container`)

## Pull Request Checklist

- [ ] Commits signed off with `git commit -s` (DCO)
- [ ] `npm run agent:check && npm test && npm run lint && npm run format:check` pass locally
- [ ] Architectural boundaries in `CONSTITUTION.md` and `docs/product/review-invariants.md` preserved
- [ ] Relevant tests, schema fixtures (`fixtures/`), and documentation updated
- [ ] For changes to prompts, context assembly, budgets, or models: evaluated via `npm run stand` (see [`docs/local-stand.md`](docs/local-stand.md))
- [ ] For a new provider adapter: the checklist in [`docs/contributing-providers.md`](docs/contributing-providers.md) is complete
