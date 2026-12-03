import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runFixtureReviewFlow } from "./review-delivery.test-helper.js";

const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

test("grom --help prints the stable CLI header", () => {
  const result = spawnSync(process.execPath, [cliPath, "--help"], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^GROM\n\nUsage:\n {2}grom \[options\]/);
  assert.match(result.stdout, /grom serve/);
  assert.match(result.stdout, /grom init --directory/);
  assert.match(result.stdout, /grom review-local <base> <head> \[--repo-root <path>\]/);
  assert.match(result.stdout, /-h, --help\s+Show help/);
  assert.match(result.stdout, /-v, --version\s+Show version/);
  assert.equal(result.stderr, "");

  const versionResult = spawnSync(process.execPath, [cliPath, "--version"], {
    encoding: "utf8",
  });
  assert.equal(versionResult.status, 0, versionResult.stderr);
  assert.equal(versionResult.stdout.trim(), packageVersion);
});

test("grom init creates a non-secret deployment layout and never overwrites files", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    const first = spawnSync(process.execPath, [cliPath, "init", "--directory", directory], {
      encoding: "utf8",
    });
    assert.equal(first.status, 0, first.stderr);
    const second = spawnSync(process.execPath, [cliPath, "init", "--directory", directory], {
      encoding: "utf8",
    });
    assert.equal(second.status, 0, second.stderr);
    const firstResult = JSON.parse(first.stdout) as { created: string[]; preserved: string[] };
    const secondResult = JSON.parse(second.stdout) as { created: string[]; preserved: string[] };
    assert.equal(firstResult.created.length, 5);
    assert.ok(firstResult.created.includes(join(directory, "compose.claude.yaml")));
    assert.equal(secondResult.created.length, 0);
    assert.equal(secondResult.preserved.length, 5);
    const compose = readFileSync(join(directory, "compose.yaml"), "utf8");
    const environment = readFileSync(join(directory, ".env.example"), "utf8");
    const config = readFileSync(join(directory, "config", "grom.yaml"), "utf8");
    const registry = JSON.parse(
      readFileSync(join(directory, "config", "repositories.json"), "utf8"),
    ) as { repositories: Array<{ owner: string; name: string }> };
    assert.match(compose, /^ {4}image: \$\{GROM_IMAGE:\?set GROM_IMAGE to the digest-pinned /m);
    assert.match(environment, /^GROM_IMAGE=$/m);
    assert.doesNotMatch(environment, /GROM_VALIDATION_IMAGE/);
    assert.match(compose, /user: "\$\{GROM_UID:\?set GROM_UID\}:\$\{GROM_GID:\?set GROM_GID\}"/);
    assert.doesNotMatch(compose, /build:/);
    assert.match(environment, /GROM_UID=\nGROM_GID=\n/);
    assert.match(environment, /# debug \| info \| warn \| error\nGROM_LOG_LEVEL=info/);
    assert.match(compose, /max-size: "10m"[\s\S]*max-file: "5"/);
    assert.match(config, /visualStyle: expressive/);
    assert.doesNotMatch(config, /execution:|readOnlyPathPrefixes/u);
    assert.doesNotMatch(config, /advisoryCandidates/);
    assert.doesNotMatch(config, /maxChangedFiles|maxDiffBytes|maxToolCalls|tools:/u);
    assert.match(config, /maxWeightedTokens: 1000000/);
    assert.match(config, /triage:\n {2}budgets:\n {4}deep:\n {6}timeoutMs: 1800000/);
    assert.deepEqual(
      registry.repositories.map(({ owner, name }) => `${owner}/${name}`),
      ["octocat/hello-world"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const initUsage = "Usage: grom init --directory <path> [--host-state-path <host-path>]\n";

test("grom init accepts --host-state-path in both forms and either order", () => {
  const forms: ReadonlyArray<(directory: string) => readonly string[]> = [
    (directory) => ["--directory", directory, "--host-state-path", "/srv/grom/data"],
    (directory) => ["--host-state-path", "/srv/grom/data", "--directory", directory],
    (directory) => [`--directory=${directory}`, "--host-state-path=/srv/grom/data"],
    (directory) => ["--host-state-path=/srv/grom/data", `--directory=${directory}`],
    (directory) => ["--host-state-path=/srv/grom/data/", "--directory", directory],
  ];
  for (const form of forms) {
    const directory = mkdtempSync(join(tmpdir(), "grom-init-"));
    try {
      const argv = form(directory);
      const result = spawnSync(process.execPath, [cliPath, "init", ...argv], { encoding: "utf8" });
      assert.equal(result.status, 0, `${argv.join(" ")}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).created.length, 5);
      const environment = readFileSync(join(directory, ".env.example"), "utf8");
      assert.match(environment, /^GROM_HOST_STATE_PATH=\/srv\/grom\/data$/mu);
      assert.match(environment, /^GROM_DATABASE_PATH=\/srv\/grom\/data\/grom\.sqlite$/mu);
      assert.match(environment, /^GROM_LOG_DIRECTORY=\/srv\/grom\/data\/logs$/mu);
      assert.ok(!environment.includes(directory), argv.join(" "));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("grom init rejects malformed arguments with a usage error and creates nothing", () => {
  const cases = (directory: string): ReadonlyArray<readonly string[]> => [
    [],
    ["--directory"],
    ["--directory="],
    ["--directory", ""],
    ["--host-state-path", "/srv/grom/data"],
    ["--directory", directory, "--host-state-path"],
    ["--directory", directory, "--host-state-path="],
    ["--directory", directory, "--host-state-path", ""],
    ["--directory", "--host-state-path", "/srv/grom/data"],
    ["--directory", directory, "--host-state-path", "--directory"],
    ["--directory", directory, "--directory", directory],
    [`--directory=${directory}`, "--directory", directory],
    ["--directory", directory, "--host-state-path=/srv/a", "--host-state-path", "/srv/b"],
    ["--directory", directory, "--unknown", "value"],
    ["--directory", directory, "--unknown=value"],
    [directory],
    ["--directory", directory, "extra"],
  ];
  const directory = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    for (const argv of cases(directory)) {
      const result = spawnSync(process.execPath, [cliPath, "init", ...argv], {
        encoding: "utf8",
        cwd: directory,
      });
      assert.equal(result.status, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
      assert.equal(result.stdout, "", JSON.stringify(argv));
      assert.equal(result.stderr, initUsage, JSON.stringify(argv));
      assert.deepEqual(readdirSync(directory), [], JSON.stringify(argv));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("grom init reports an invalid host state path as an init failure and creates nothing", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    for (const hostStatePath of ["srv/grom/data", "-srv"]) {
      const result = spawnSync(
        process.execPath,
        [cliPath, "init", "--directory", directory, `--host-state-path=${hostStatePath}`],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 1, hostStatePath);
      assert.equal(result.stdout, "");
      assert.match(
        result.stderr,
        /^Init failed: --host-state-path must be an absolute POSIX path/u,
      );
      assert.deepEqual(readdirSync(directory), []);
    }
    for (const hostStatePath of ["/srv/$HOME/data", "/srv/grom:ro/data", "/srv/my grom/data"]) {
      const result = spawnSync(
        process.execPath,
        [cliPath, "init", "--directory", directory, "--host-state-path", hostStatePath],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 1, hostStatePath);
      assert.equal(result.stdout, "");
      assert.match(
        result.stderr,
        /^Init failed: --host-state-path must not contain whitespace, control characters, or any of /u,
      );
      assert.deepEqual(readdirSync(directory), []);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("grom serve fails before listening when required configuration is absent", () => {
  const result = spawnSync(process.execPath, [cliPath, "serve"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Serve failed: GROM_DATABASE_PATH is required/);
});

test("grom review-local --help prints its usage without touching Git, Docker, or credentials", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-local-cli-"));
  try {
    for (const argv of [["--help"], ["-h"], ["HEAD~1", "HEAD", "--help"]]) {
      const result = spawnSync(process.execPath, [cliPath, "review-local", ...argv], {
        encoding: "utf8",
        cwd: directory,
        env: { PATH: "" },
      });
      assert.equal(result.status, 0, `${argv.join(" ")}: ${result.stderr}`);
      assert.match(result.stdout, /^Usage: grom review-local <base> <head> /u);
      assert.equal(result.stderr, "");
      assert.deepEqual(readdirSync(directory), []);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("grom review-local rejects malformed arguments with its usage on stderr", () => {
  for (const argv of [[], ["HEAD~1"], ["HEAD~1", "HEAD", "--unknown", "value"]]) {
    const result = spawnSync(process.execPath, [cliPath, "review-local", ...argv], {
      encoding: "utf8",
    });
    assert.equal(result.status, 2, JSON.stringify(argv));
    assert.equal(result.stdout, "", JSON.stringify(argv));
    assert.match(result.stderr, /^Usage: grom review-local <base> <head> /u, JSON.stringify(argv));
  }
});

test("grom rejects unsupported arguments", () => {
  const result = spawnSync(process.execPath, [cliPath, "--unknown"], {
    encoding: "utf8",
  });

  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Unknown argument: --unknown/);
});

test("grom report defaults to seven-day Markdown and validates bounds and JSON format", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-report-cli-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    await runFixtureReviewFlow({ databasePath, repeat: 1, outputLanguage: "en" });
    const markdown = spawnSync(process.execPath, [cliPath, "report"], {
      encoding: "utf8",
      env: { ...process.env, GROM_DATABASE_PATH: databasePath },
    });
    assert.equal(markdown.status, 0, markdown.stderr);
    assert.match(markdown.stdout, /^# GROM report/);
    const json = spawnSync(
      process.execPath,
      [cliPath, "report", "--since", "1h", "--format", "json"],
      { encoding: "utf8", env: { ...process.env, GROM_DATABASE_PATH: databasePath } },
    );
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).schema_version, "grom-report.v1");
    const invalid = spawnSync(process.execPath, [cliPath, "report", "--since", "91d"], {
      encoding: "utf8",
      env: { ...process.env, GROM_DATABASE_PATH: databasePath },
    });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /from 1h to 90d/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
