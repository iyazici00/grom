import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

function loadMigration(version: number, name: string): Migration {
  const filename = `${String(version).padStart(4, "0")}_${name}.sql`;
  return {
    version,
    name,
    sql: readFileSync(new URL(`../../migrations/${filename}`, import.meta.url), "utf8"),
  };
}

export const initialMigrations: readonly Migration[] = [loadMigration(1, "initial")];

interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

function checksum(sql: string): string {
  return `sha256:${createHash("sha256").update(sql).digest("hex")}`;
}

function validateMigrationList(migrations: readonly Migration[]): void {
  if (migrations[0]?.version !== 1) {
    throw new Error("migration history must start at version 1");
  }
  let previousVersion = 0;
  const names = new Set<string>();
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version !== previousVersion + 1) {
      throw new Error("migration versions must be contiguous safe integers from version 1");
    }
    if (migration.name.length === 0 || migration.sql.length === 0) {
      throw new Error(`migration ${migration.version} must have a name and SQL`);
    }
    if (names.has(migration.name)) {
      throw new Error(`migration name ${migration.name} is duplicated`);
    }
    names.add(migration.name);
    previousVersion = migration.version;
  }
}

function readAppliedMigrations(database: Database.Database): AppliedMigration[] {
  const metadataExists = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .pluck()
    .get();
  if (metadataExists === undefined) {
    return [];
  }
  return database
    .prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version")
    .all() as AppliedMigration[];
}

function verifyAppliedMigrations(
  database: Database.Database,
  applied: readonly AppliedMigration[],
  migrations: readonly Migration[],
): void {
  for (const [index, appliedMigration] of applied.entries()) {
    if (appliedMigration.version !== index + 1) {
      throw new Error("database migration history is not contiguous from version 1");
    }
    const migration = migrations.find(({ version }) => version === appliedMigration.version);
    if (migration === undefined) {
      throw new Error(`database migration ${appliedMigration.version} is newer than this build`);
    }
    if (
      migration.name !== appliedMigration.name ||
      checksum(migration.sql) !== appliedMigration.checksum
    ) {
      throw new Error(`database migration ${appliedMigration.version} does not match this build`);
    }
  }
  const recordedVersion = applied.at(-1)?.version ?? 0;
  const userVersion = database.pragma("user_version", { simple: true });
  if (userVersion !== recordedVersion) {
    throw new Error(
      `database user_version ${String(userVersion)} does not match migration history ${recordedVersion}`,
    );
  }
}

function applyMigration(
  database: Database.Database,
  migration: Migration,
  appliedAtMs: number,
): void {
  database.exec("BEGIN EXCLUSIVE");
  try {
    database.exec(migration.sql);
    database
      .prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at_ms) VALUES (?, ?, ?, ?)",
      )
      .run(migration.version, migration.name, checksum(migration.sql), appliedAtMs);
    database.pragma(`user_version = ${migration.version}`);
    database.exec("COMMIT");
  } catch (error) {
    if (database.inTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}

export function applyMigrations(
  database: Database.Database,
  migrations: readonly Migration[] = initialMigrations,
): number[] {
  if (database.inTransaction) {
    throw new Error("migrations cannot run inside an existing transaction");
  }
  validateMigrationList(migrations);
  database.pragma("foreign_keys = ON");
  const applied = readAppliedMigrations(database);
  verifyAppliedMigrations(database, applied, migrations);
  const appliedVersions = new Set(applied.map(({ version }) => version));
  const newlyApplied: number[] = [];

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }
    applyMigration(database, migration, Date.now());
    newlyApplied.push(migration.version);
  }

  return newlyApplied;
}
