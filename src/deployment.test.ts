import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";

test("coordinator OCI label matches the package release version", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const versionSource = readFileSync("src/version.ts", "utf8");
  assert.match(
    dockerfile,
    new RegExp(
      `org\\.opencontainers\\.image\\.version="${packageJson.version.replaceAll(".", "\\.")}"`,
    ),
  );
  assert.match(
    versionSource,
    new RegExp(`GROM_VERSION = "${packageJson.version.replaceAll(".", "\\.")}"`),
  );
  assert.match(dockerfile, /FROM build AS test[\s\S]*COPY Dockerfile \.\//);
  const testStage = /^FROM build AS test\n([\s\S]*?)(?=^FROM )/m.exec(dockerfile)?.[1];
  assert.ok(testStage);
  for (const path of ["AGENTS.md", "CLAUDE.md", "CONSTITUTION.md", ".dockerignore"]) {
    assert.match(testStage, new RegExp(path.replaceAll(".", "\\.")));
  }
  assert.match(testStage, /COPY docs \.\/docs/);
  assert.match(testStage, /apt-get install -y --no-install-recommends git/);
  assert.match(testStage, /COPY \.github\/workflows\/ci\.yml \.\/\.github\/workflows\/ci\.yml/);
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const smokeJob = /^ {2}smoke:\n([\s\S]*?)(?=^ {2}[a-z-]+:)/m.exec(workflow)?.[1];
  assert.ok(smokeJob);
  assert.match(smokeJob, /apt-get install -y --no-install-recommends git/);
});

test("CI runs an enforced sharded gate after a dependency-free preflight", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(workflow, /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]$/m);
  assert.match(
    workflow,
    /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
  );
  for (const job of ["smoke", "agent-contract", "security-container"]) {
    assert.match(workflow, new RegExp(`^ {2}${job}:$`, "m"));
  }
  const agentContract = /^ {2}agent-contract:\n([\s\S]*?)(?=^ {2}[a-z-]+:)/m.exec(workflow)?.[1];
  assert.ok(agentContract);
  assert.doesNotMatch(agentContract, /npm ci|npm run build|cache:/);
  assert.match(agentContract, /node-version: 24$/m);
  const smoke = /^ {2}smoke:\n([\s\S]*?)(?=^ {2}[a-z-]+:)/m.exec(workflow)?.[1];
  assert.ok(smoke);
  assert.match(smoke, /needs: agent-contract/);
  assert.match(smoke, /shard: \[1, 2\]/);
  assert.match(smoke, /--test-shard=\$\{\{ matrix\.shard \}\}\/2/);
  assert.equal((smoke.match(/npm run build/g) ?? []).length, 1);
  assert.doesNotMatch(smoke, /npm test/);
  const security = /^ {2}security-container:\n([\s\S]*)$/m.exec(workflow)?.[1];
  assert.ok(security);
  assert.match(security, /^ {4}needs: agent-contract$/m);
  assert.doesNotMatch(workflow, /actions\/checkout@11d5960|actions\/setup-node@a0853c/);
  assert.doesNotMatch(workflow, /npm ci(?! --no-audit --no-fund)/);
});

test("coordinator package and image exclude test-only payload with one schema allowlist", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    files: readonly string[];
  };
  const dockerfile = readFileSync("Dockerfile", "utf8");
  for (const pattern of ["*.test.js", "*.test.d.ts", "*test-helper.js", "*test-helper.d.ts"]) {
    assert.match(dockerfile, new RegExp(`-name '${pattern.replaceAll("*", "\\*")}'`));
  }
  for (const path of ["docker", "fixtures", "schemas"]) {
    assert.equal(packageJson.files.includes(path), false);
  }
  const packageSchemas = packageJson.files.filter((path) => path.startsWith("schemas/")).sort();
  const productionStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM node:24-trixie-slim"));
  const imageSchemas = [...productionStage.matchAll(/^COPY (schemas\/\S+) \.\/schemas\/\S+$/gmu)]
    .map((match) => match[1])
    .filter((path): path is string => path !== undefined)
    .sort();
  assert.deepEqual(imageSchemas, packageSchemas);
  assert.match(dockerfile, /COPY --from=runtime-payload \/opt\/grom\/dist \.\/dist/);
  assert.doesNotMatch(productionStage, /^COPY fixtures \.\/fixtures$/m);
  for (const path of ["engines/claude-review-entry", "engines/fixture-engine", "review-eval"]) {
    assert.equal(packageJson.files.includes(`!dist/${path}.*`), true);
    assert.match(dockerfile, new RegExp(`-name '${path.split("/").at(-1)}\\.\\*'`));
  }
});

test("provider images pin both subscription runtimes and isolated runners", () => {
  const codex = readFileSync("docker/codex.Dockerfile", "utf8");
  const claude = readFileSync("docker/claude.Dockerfile", "utf8");
  assert.match(codex, /codex-cli 0\.156\.1/);
  assert.match(claude, /claude-agent-sdk[^\n]+0\.3\.281/);
  assert.match(codex, /docker\/codex\/package-lock\.json/);
  assert.match(claude, /docker\/claude\/package-lock\.json/);
  assert.match(claude, /claude-auth-runner\.js/);
  assert.match(claude, /claude-auth-status\.js/);
  const coordinator = readFileSync("Dockerfile", "utf8");
  // Review checkout extracts archives with the system tar, so the base image must include it.
  assert.match(coordinator, /node:24-trixie-slim@/);
});

test("reference Compose bounds local logs and operator runbook uses one-shot CLI containers", () => {
  const compose = readFileSync("deploy/reference/compose.yaml", "utf8");
  const runbook = readFileSync("deploy/reference/README.md", "utf8");
  assert.match(compose, /driver: json-file/);
  assert.match(compose, /max-size: "10m"/);
  assert.match(compose, /max-file: "5"/);
  for (const command of ["doctor", "report", "support-bundle", "backup", "restore"]) {
    assert.match(runbook, new RegExp(`docker compose run --rm --no-deps coordinator ${command}`));
  }
  assert.doesNotMatch(runbook, /docker compose exec coordinator/);
  assert.match(runbook, /docker compose logs --no-color --since 1h coordinator/);
});

test("reference Compose runs the coordinator under an init that reaps orphaned git daemons", () => {
  const compose = readFileSync("deploy/reference/compose.yaml", "utf8");
  // `git fetch` detaches auto-maintenance via setsid; without init, zombie git processes accumulate.
  assert.match(compose, /^ {4}init: true$/m);
});

test("reference deployment keeps durable logs inside the host state root", () => {
  const environment = readFileSync("deploy/reference/.env.example", "utf8");
  const statePath = /^GROM_HOST_STATE_PATH=(.+)$/m.exec(environment)?.[1];
  assert.ok(statePath !== undefined);
  assert.match(environment, new RegExp(`^GROM_LOG_DIRECTORY=${statePath}/logs$`, "m"));
  assert.match(environment, /^GROM_LOG_MAX_FILE_MIB=32$/m);
  assert.match(environment, /^GROM_LOG_MAX_FILES=16$/m);
  assert.match(environment, /^GROM_LOG_MAX_TOTAL_MIB=512$/m);
  assert.match(readFileSync("deploy/reference/README.md", "utf8"), /state\/logs/);
});

// Startup sweeps everything inside the snapshots parent directory regardless of owner: placing
// doctor probes there caused coordinator startup to delete a live probe directory.
test("doctor quota snapshots use the configured host-visible state root", () => {
  const operator = readFileSync("src/operator.ts", "utf8");
  assert.match(operator, /createOperatorProbeDirectory/);
  assert.doesNotMatch(operator, /createAnalysisSnapshotDirectory/);
  assert.doesNotMatch(operator, /tmpdir\(\)/);
});

test("report publishes only the current closed JSON schema", () => {
  const v1 = JSON.parse(readFileSync("schemas/grom-report.v1.schema.json", "utf8")) as {
    $id: string;
    additionalProperties: boolean;
    properties: Record<string, unknown>;
  };
  assert.equal(v1.$id, "urn:grom:schema:grom-report:v1");
  assert.equal(v1.additionalProperties, false);
  const notices = v1.properties.failure_notices as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(notices.properties).sort(), ["current", "events"]);
});

test("shipped reference configuration provisions both providers and production limits", () => {
  const example = readFileSync("deploy/reference/grom.example.yaml", "utf8");
  const environment = readFileSync("deploy/reference/.env.example", "utf8");
  const config = resolveGromConfig(parseGromConfig(example), undefined).config;
  assert.match(example, /claude:\n {6}enabled: true/);
  assert.match(example, /weights: \{ codex: 50, claude: 50 \}/);
  assert.match(example, /fallback:\n {4}enabled: true/);
  assert.equal(config.admission.maxModelAttempts, 2);
  assert.deepEqual(config.quota.unreadable, {
    windowMs: 86_400_000,
    maxInvocationsPerRepository: 200,
    maxInvocationsPerInstance: 200,
  });
  assert.match(environment, /^# GROM_CLAUDE_IMAGE=$/m);
  assert.match(environment, /^# GROM_CLAUDE_HOME=.+$/m);
});

test("an enabled provider without its runtime variables degrades instead of crashing serve", () => {
  const serve = readFileSync("src/serve.ts", "utf8");
  assert.doesNotMatch(
    serve,
    /throw new Error\("enabled Claude provider requires GROM_CLAUDE_IMAGE and GROM_CLAUDE_HOME"\)/,
  );
  assert.match(serve, /claudeRoutable = false;/);
  assert.match(serve, /codexRoutable = false;/);
});

test("fallback policy admits only failures that prove no inference started", () => {
  const schema = JSON.parse(readFileSync("schemas/grom-config.v1.schema.json", "utf8")) as {
    properties: Record<string, { properties: Record<string, unknown> }>;
  };
  const engine = schema.properties.engine as {
    properties: { fallback: { properties: { on: { items: { enum: string[] } } } } };
  };
  assert.deepEqual(engine.properties.fallback.properties.on.items.enum.slice().sort(), [
    "provider_unavailable",
    "rate_limited",
    "transient_capacity",
  ]);
});
