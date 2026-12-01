import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { backupDatabase, restoreDatabase, validateConfiguration } from "./operator.js";
import { runFixtureReviewFlow } from "./review-delivery.test-helper.js";
import {
  backupDatabasePath,
  readSupportBundle,
  restoreDatabasePath,
  verifyDatabasePath,
} from "./storage/operator-storage.js";

// A backup saved under the snapshot parent would be removed on startup along with the only copy of
// the database.
test("a backup written into the snapshot parent is rejected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-backup-"));
  try {
    await assert.rejects(
      backupDatabase(join(directory, "snapshots", "grom.sqlite"), {
        GROM_HOST_STATE_PATH: directory,
        GROM_DATABASE_PATH: join(directory, "grom.sqlite"),
        GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
        GROM_GITHUB_APP_ID: "4000001",
        GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(tmpdir(), "secrets", "github-key.pem"),
        GROM_GITHUB_WEBHOOK_SECRET_PATH: join(tmpdir(), "secrets", "github-webhook"),
        GROM_GITHUB_INSTALLATION_ID: "100000001",
        GROM_GITHUB_REPOSITORY_ID: "200000001",
        GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
        GROM_CODEX_HOME: join(directory, "codex-home"),
      }),
      /backup output must be outside the analysis snapshot parent/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Restoring the database under the snapshot parent would let startup cleanup delete the restored
// file.
test("a restored database written into the snapshot parent is rejected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-restore-"));
  try {
    await assert.rejects(
      restoreDatabase(
        join(directory, "backup.sqlite"),
        join(directory, "snapshots", "grom.sqlite"),
        { GROM_HOST_STATE_PATH: directory },
      ),
      /restore database must be outside the analysis snapshot parent/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("English typed Review publishes under Russian presentation and survives backup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const flow = await runFixtureReviewFlow({ databasePath, repeat: 1, outputLanguage: "ru" });
    assert.equal(flow.runs[0]?.verdict, "CLEAN");
    const runId = flow.runs[0]?.runId;
    assert.ok(runId);
    const legacyUsageJson = JSON.stringify({
      weightedTokens: 0,
      toolCalls: 0,
      costMicrounits: 0,
    });
    const currentUsageJson = JSON.stringify({
      weightedTokens: 0,
      toolCalls: 2,
      costMicrounits: 0,
      cacheWriteInputTokens: 0,
    });
    const database = new Database(databasePath);
    try {
      assert.equal(
        database
          .prepare("SELECT COUNT(*) FROM model_invocations WHERE run_id = ?")
          .pluck()
          .get(runId),
        0,
      );
      const insert = database.prepare(`INSERT INTO model_invocations (
        id, run_id, installation_id, repository_id, workflow, state, quota_visibility,
        usage_status, usage_json, response_digest, reserved_at_ms, finished_at_ms, provider, usage_version
      ) SELECT ?, id, installation_id, repository_id, workflow, 'completed', 'not_applicable',
        'measured', ?, ?, ?, ?, 'codex', ? FROM runs WHERE id = ?`);
      insert.run("fixture-usage-v1", legacyUsageJson, `sha256:${"1".repeat(64)}`, 1, 1, 1, runId);
      insert.run("fixture-usage-v2", currentUsageJson, `sha256:${"2".repeat(64)}`, 2, 2, 2, runId);
    } finally {
      database.close();
    }
    const bundle = readSupportBundle(databasePath, runId) as {
      readonly invocations: readonly {
        readonly usageVersion: number;
        readonly usageJson: string | null;
      }[];
    };
    assert.deepEqual(
      bundle.invocations.map(({ usageVersion, usageJson }) => ({ usageVersion, usageJson })),
      [
        { usageVersion: 1, usageJson: legacyUsageJson },
        { usageVersion: 2, usageJson: currentUsageJson },
      ],
    );
    assert.doesNotMatch(legacyUsageJson, /cacheWriteInputTokens/u);

    const serialized = JSON.stringify(bundle);
    assert.match(serialized, /grom-support-bundle\.v5/);
    assert.match(serialized, new RegExp(runId));
    for (const forbidden of [
      "prompt",
      "rawOutput",
      "modelResponse",
      "repositoryContents",
      "secret",
    ]) {
      assert.doesNotMatch(
        serialized.toLocaleLowerCase("en-US"),
        new RegExp(forbidden.toLocaleLowerCase("en-US")),
      );
    }

    const backupPath = join(directory, "backups", "grom.sqlite");
    await backupDatabasePath(databasePath, backupPath);
    const restorePath = join(directory, "restore", "grom.sqlite");
    await restoreDatabasePath(backupPath, restorePath);
    assert.deepEqual(verifyDatabasePath(restorePath), {
      quickCheck: "ok",
      foreignKeyViolations: 0,
    });
    await assert.rejects(restoreDatabasePath(backupPath, restorePath), /already exists/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("validateConfiguration accepts Claude-only setups without Codex variables and reports resolved publicationMode", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-validate-"));
  try {
    const configPath = join(directory, "grom.yaml");
    const claudeHome = join(directory, "claude-home");
    mkdirSync(claudeHome, { mode: 0o700 });
    writeFileSync(
      configPath,
      [
        "version: 1",
        "engine:",
        "  routing:",
        "    mode: fixed",
        "    provider: claude",
        "  providers:",
        "    codex:",
        "      enabled: false",
        "    claude:",
        "      enabled: true",
        "      credential: subscription",
        "review:",
        "  publicationMode: enforce",
      ].join("\n"),
    );
    const result = validateConfiguration({
      GROM_HOST_STATE_PATH: directory,
      GROM_DATABASE_PATH: join(directory, "grom.sqlite"),
      GROM_CONFIG_PATH: configPath,
      GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
      GROM_GITHUB_APP_ID: "4000001",
      GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(directory, "github-key.pem"),
      GROM_GITHUB_WEBHOOK_SECRET_PATH: join(directory, "github-webhook"),
      GROM_GITHUB_INSTALLATION_ID: "100000001",
      GROM_GITHUB_REPOSITORY_ID: "200000001",
      GROM_CLAUDE_IMAGE: `sha256:${"b".repeat(64)}`,
      GROM_CLAUDE_HOME: claudeHome,
    }) as { valid: boolean; publicationMode: string };
    assert.equal(result.valid, true);
    assert.equal(result.publicationMode, "enforce");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
