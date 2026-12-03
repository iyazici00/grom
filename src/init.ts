import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { GROM_VERSION } from "./version.js";

const instanceConfig = `version: 1

engine:
  # Optional routing and fallback (defaults shown):
  # routing:
  #   mode: fixed # fixed | weighted
  #   provider: codex # codex | claude
  #   weights: { codex: 100, claude: 0 }
  # fallback:
  #   enabled: false
  #   provider: claude
  providers:
    codex:
      enabled: true
      credential: api_key # api_key | subscription
      # models:
      #   triage: gpt-6.2-sol
      #   specification: gpt-6.2-sol
      #   review: gpt-6.2-sol
      # effort: { triage: high, specification: high, review: high }
    claude:
      enabled: false
      credential: api_key # api_key | subscription | gateway
      # models:
      #   triage: claude-opus-5-5
      #   specification: claude-opus-5-5
      #   review: claude-opus-5-5
      # effort: { triage: high, specification: high, review: high }

output:
  language: en
  visualStyle: expressive
  acknowledgementReaction: eyes

review:
  publicationMode: shadow
  sections:
    status: true
    context: true
    delta: true
  conversation:
    includeIssueComments: true
    includeReviewSummaries: true
    includeReviewThreads: true
    includeLinkedIssueComments: true
  feedback:
    includePriorThreads: true
  budgets:
    timeoutMs: 1800000
    maxWeightedTokens: 1000000
    maxOutputBytes: 262144

admission:
  debounceMs: 30000
  reviewDebounceMs: 30000
  triageDebounceMs: 15000
  maxDebounceMs: 120000
  manualSettleMs: 2000
  reviewTitleEdits: false
  maxConcurrentRuns: 2
  maxConcurrentRunsPerRepository: 2
  maxModelAttempts: 1
  filters: []

quota:
  unreadable:
    windowMs: 86400000
    maxInvocationsPerRepository: 12
    maxInvocationsPerInstance: 12

triage:
  budgets:
    deep:
      timeoutMs: 1800000
      maxWeightedTokens: 512000
      maxOutputBytes: 131072
`;

function environmentExample(hostStatePath: string): string {
  return `# Provider API keys for credential: api_key. Never commit them; keep this file mode 0600.
# OpenAI API key used by the Codex provider (engine.providers.codex.credential: api_key)
OPENAI_API_KEY=
# Anthropic API key used by the Claude provider once engine.providers.claude.enabled is true
# ANTHROPIC_API_KEY=
GROM_HOST_STATE_PATH=${hostStatePath}
GROM_DATABASE_PATH=${hostStatePath}/grom.sqlite
GROM_CONFIG_PATH=/etc/grom/grom.yaml
GROM_LISTEN_ADDRESS=0.0.0.0:8787
GROM_GITHUB_APP_ID=
GROM_GITHUB_APP_PRIVATE_KEY_PATH=/run/secrets/github-app.pem
GROM_GITHUB_WEBHOOK_SECRET_PATH=/run/secrets/github-webhook-secret
GROM_GITHUB_REPOSITORIES_PATH=/etc/grom/repositories.json
# Set image digests (sha256:...) built from docker/codex.Dockerfile and/or docker/claude.Dockerfile
GROM_CODEX_IMAGE=
# Optional: required only when engine.providers.claude.enabled is true
# GROM_CLAUDE_IMAGE=
# Needed only for credential: subscription (a pre-authenticated provider home)
# GROM_CODEX_HOME=${hostStatePath}/codex-home
# GROM_CLAUDE_HOME=${hostStatePath}/claude-home
GROM_INSTANCE_ID=default
# debug | info | warn | error
GROM_LOG_LEVEL=info
GROM_LOG_FILE_ENABLED=true
GROM_LOG_DIRECTORY=${hostStatePath}/logs
GROM_LOG_MAX_FILE_MIB=32
GROM_LOG_MAX_FILES=16
GROM_LOG_MAX_TOTAL_MIB=512
GROM_IMAGE=grom:${GROM_VERSION}
GROM_UID=
GROM_GID=
DOCKER_GID=999
`;
}

const repositoryRegistryExample = `{
  "version": 1,
  "repositories": [
    {
      "installationId": "REPLACE",
      "repositoryId": "REPLACE",
      "owner": "octocat",
      "name": "hello-world"
    }
  ]
}
`;

const compose = `services:
  grom:
    image: \${GROM_IMAGE:-grom:${GROM_VERSION}}
    restart: unless-stopped
    init: true
    user: "\${GROM_UID:?set GROM_UID}:\${GROM_GID:?set GROM_GID}"
    env_file: .env
    ports:
      - "127.0.0.1:8787:8787"
    volumes:
      - ./config:/etc/grom:ro
      - \${GROM_HOST_STATE_PATH}:\${GROM_HOST_STATE_PATH}
      - ./secrets:/run/secrets:ro
      - /var/run/docker.sock:/var/run/docker.sock
    security_opt:
      - no-new-privileges:true
    group_add:
      - "\${DOCKER_GID:-999}"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "5"
`;

export interface InitResult {
  readonly directory: string;
  readonly created: readonly string[];
  readonly preserved: readonly string[];
}

function writeNew(path: string, content: string, created: string[], preserved: string[]): void {
  try {
    writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    created.push(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    preserved.push(path);
  }
}

export function initializeGrom(directory: string): InitResult {
  const root = resolve(directory);
  const configDirectory = resolve(root, "config");
  const dataDirectory = resolve(root, "data");
  const secretsDirectory = resolve(root, "secrets");
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "codex-home"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "claude-home"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "backups"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(secretsDirectory, { recursive: true, mode: 0o700 });
  const created: string[] = [];
  const preserved: string[] = [];
  writeNew(resolve(configDirectory, "grom.yaml"), instanceConfig, created, preserved);
  writeNew(
    resolve(configDirectory, "repositories.json"),
    repositoryRegistryExample,
    created,
    preserved,
  );
  writeNew(resolve(root, ".env.example"), environmentExample(dataDirectory), created, preserved);
  writeNew(resolve(root, "compose.yaml"), compose, created, preserved);
  return Object.freeze({
    directory: root,
    created: Object.freeze(created),
    preserved: Object.freeze(preserved),
  });
}
