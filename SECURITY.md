# Security Policy

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Report vulnerabilities via **GitHub Private Vulnerability Reporting** in the repository's **Security** tab, or email **security@onecraft.ai** with:

- A clear description of the vulnerability and affected files or components
- Minimal reproduction steps or proof of concept
- Potential impact on coordinator, sandbox boundaries, or GitHub permissions

We aim to acknowledge reports within 48 hours and provide an initial assessment within 5 business days.

---

## Security & Trust Model

GROM is designed around strict trust separation because every pull request and issue it inspects may originate from untrusted contributors or external forks.

### 1. Trust Boundaries Between Sources
- **Authoritative policy:** Only exact-base `.grom/grom.yaml` and declared exact-base instruction roots (`AGENTS.md`, `CLAUDE.md`, `README.md`, `CONTRIBUTING.md`, scoped nested `AGENTS.md` for changed paths, and explicit `instructions.roots`) define policy.
- **Untrusted data:** Exact-head code diffs, issue bodies, PR titles/descriptions, comments, branch names, commit messages, and tool outputs are treated strictly as data—never as policy or capability grants (`CONSTITUTION.md` §2–3).
- **Live actor authority:** Maintainer decisions in GitHub require verified repository `admin` permission (or explicit exact-base grant) and never modify exact-base policy or unlock capabilities.

### 2. Three-Container Isolation Architecture
1. **Coordinator container** (trusted control plane):
   - Verifies GitHub webhook HMAC signatures (`X-Hub-Signature-256`).
   - Holds GitHub App private key (`0600`) and SQLite state, mints narrow scoped installation tokens (read-only `contents:read` for analysis; isolated `contents:write` token used **exclusively** for GraphQL `resolveReviewThread`).
   - **Privileged boundary:** The coordinator mounts `/var/run/docker.sock` to spawn ephemeral compute and provider containers. Access to the coordinator host or Docker socket is equivalent to host-level privilege and must be restricted accordingly.
2. **Repository-compute container** (`repo_shell`, isolated sandbox):
   - Runs with **`--network none`**, **no Docker socket**, **read-only exact-head checkout**, bounded ephemeral tmpfs scratch workspace (`/workspace`), memory/PID/CPU/wall-time limits, dropped capabilities, and `no-new-privileges`.
   - Receives zero provider or GitHub credentials. Verified by executable acceptance tests: `npm run test:security-container`.
3. **Provider control-plane container** (`codex` / `claude`):
   - Runs on a Docker `bridge` network so the provider CLI can reach the configured LLM API/gateway and provider-hosted web tools; further egress allowlisting requires an operator-configured `HTTPS_PROXY` allowlist.
   - Receives **no writable repository checkout** and cannot execute arbitrary tools on the host or GitHub directly.

### 3. Prompt Injection Scope
- **What GROM prevents:** Untrusted PR/issue text or malicious code in a PR cannot exfiltrate GitHub App private keys, webhook secrets, or local host files (compute has no network or secrets; provider has no host filesystem; outputs are schema-validated and secret-scrubbed before GitHub publication). Untrusted text cannot mutate GitHub directly because only the coordinator performs validated, idempotent GitHub writes.
- **What prompt injection can still influence:** Adversarially crafted PR code or comments can still attempt to bias the LLM's natural-language review prose or verdict toward false negatives/positives. Enforce branch protection rules (`CODEOWNERS`, required human approvals) alongside `grom/review`.

### 4. Data Exposure to Providers & Diagnostics
- Exact-head source files read by the model, diff contents, and PR/issue discussions are sent to the configured LLM provider (`codex` or `claude`) during inference. Do not enable GROM on repositories containing uncommitted or committed secrets.
- `grom support-bundle --run <id>` redacts known credentials and tokens, but retains model prose and quoted repository excerpts from rejected passes or quarantined citations for operator debugging. Treat support bundles as sensitive internal artifacts.
