import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  assertHostVisiblePath,
  createAnalysisSnapshotDirectory,
  createOperatorProbeDirectory,
  resolveHostStatePath,
  sweepAbandonedSnapshots,
} from "./runtime-paths.js";

test("host-visible state mapping accepts only paths inside one absolute state root", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-state-"));
  try {
    const codexHome = join(directory, "codex-home");
    mkdirSync(codexHome, { mode: 0o700 });
    const root = resolveHostStatePath({ GROM_HOST_STATE_PATH: directory });
    assert.equal(root, realpathSync(directory));
    assert.doesNotThrow(() => assertHostVisiblePath(codexHome, root, "Codex home"));
    assert.doesNotThrow(() =>
      assertHostVisiblePath(join(directory, "grom.sqlite"), root, "database"),
    );
    assert.throws(
      () => assertHostVisiblePath(join(tmpdir(), "foreign.sqlite"), root, "database"),
      /inside GROM_HOST_STATE_PATH/,
    );
    mkdirSync(join(directory, "snapshots"), { mode: 0o700 });
    assert.throws(
      () => assertHostVisiblePath(join(directory, "snapshots"), root, "GROM database"),
      /outside the analysis snapshot parent/,
    );
    assert.throws(
      () =>
        assertHostVisiblePath(join(directory, "snapshots", "grom.sqlite"), root, "GROM database"),
      /outside the analysis snapshot parent/,
    );
    assert.throws(
      () => resolveHostStatePath({ GROM_HOST_STATE_PATH: "relative" }),
      /must be absolute/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Resolve symlinks before checking either directory boundary. A lexically safe path can land under
// the snapshot parent or outside state.
test("a configured path reaching past a boundary through a symlink is rejected", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-state-symlink-"));
  const foreign = mkdtempSync(join(tmpdir(), "grom-state-foreign-"));
  try {
    const root = resolveHostStatePath({ GROM_HOST_STATE_PATH: directory });
    mkdirSync(join(directory, "snapshots", "logs"), { recursive: true, mode: 0o700 });
    symlinkSync(join(directory, "snapshots", "logs"), join(directory, "logs"));
    symlinkSync(foreign, join(directory, "escape"));
    assert.throws(
      () => assertHostVisiblePath(join(directory, "logs"), root, "GROM_LOG_DIRECTORY"),
      /outside the analysis snapshot parent/,
    );
    assert.throws(
      () => assertHostVisiblePath(join(directory, "escape"), root, "Codex home"),
      /inside GROM_HOST_STATE_PATH/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(foreign, { recursive: true, force: true });
  }
});

// Secrets and configuration are usually mounted outside state. Cleanup will remove anything under
// the snapshot parent regardless of how it got there.
test("a path mounted outside the state root is held to the snapshot boundary alone", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-state-outside-"));
  try {
    const root = resolveHostStatePath({ GROM_HOST_STATE_PATH: directory });
    assert.doesNotThrow(() =>
      assertHostVisiblePath(
        join(tmpdir(), "secrets", "github-key.pem"),
        root,
        "GROM_GITHUB_APP_PRIVATE_KEY_PATH",
        "outside-snapshots",
      ),
    );
    assert.throws(
      () =>
        assertHostVisiblePath(
          join(directory, "snapshots", "github-key.pem"),
          root,
          "GROM_GITHUB_APP_PRIVATE_KEY_PATH",
          "outside-snapshots",
        ),
      /outside the analysis snapshot parent/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("analysis snapshots use the configured host-visible root without TMPDIR", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-snapshot-root-"));
  try {
    const snapshot = createAnalysisSnapshotDirectory("doctor-", {
      GROM_HOST_STATE_PATH: directory,
      TMPDIR: join(directory, "ignored-tmp"),
    });
    assert.ok(snapshot.startsWith(`${realpathSync(directory)}/snapshots/doctor-`));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Killing the process skips the owning run's finally block and can leave repository snapshots
// behind indefinitely.
test("coordinator startup removes snapshots left by a killed incarnation", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-sweep-"));
  try {
    const environment = { GROM_HOST_STATE_PATH: directory };
    const abandoned = createAnalysisSnapshotDirectory("grom-git-review-", environment);
    writeFileSync(join(abandoned, "HEAD"), "ref: refs/heads/main\n");
    const foreign = join(directory, "grom.sqlite");
    writeFileSync(foreign, "database");

    assert.deepEqual(sweepAbandonedSnapshots(environment), {
      removed: [basename(abandoned)],
      failures: [],
    });

    assert.equal(existsSync(abandoned), false);
    assert.equal(existsSync(join(directory, "snapshots")), true);
    assert.equal(existsSync(foreign), true);
    assert.deepEqual(sweepAbandonedSnapshots(environment), { removed: [], failures: [] });

    const afterSweep = createAnalysisSnapshotDirectory("grom-git-review-", environment);
    assert.equal(existsSync(afterSweep), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Startup cleanup must preserve an active doctor probe. Removing its directory can produce
// claude_auth_unavailable even with working credentials.
test("the snapshot sweep leaves the operator probe directory alone", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-probe-"));
  try {
    const environment = { GROM_HOST_STATE_PATH: directory };
    const probe = createOperatorProbeDirectory("grom-doctor-quota-", environment);
    const abandoned = createAnalysisSnapshotDirectory("grom-git-review-", environment);
    assert.ok(probe.startsWith(`${realpathSync(directory)}/operator/grom-doctor-quota-`));

    assert.deepEqual(sweepAbandonedSnapshots(environment), {
      removed: [basename(abandoned)],
      failures: [],
    });

    assert.equal(existsSync(probe), true);
    assert.equal(existsSync(abandoned), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Without GROM_HOST_STATE_PATH, snapshots use TMPDIR as their parent. Cleaning that parent could
// delete unrelated files.
test("a sweep without a host-visible state root touches nothing", () => {
  const witness = mkdtempSync(join(tmpdir(), "grom-sweep-witness-"));
  try {
    assert.deepEqual(sweepAbandonedSnapshots({}), { removed: [], failures: [] });
    assert.equal(existsSync(witness), true);
  } finally {
    rmSync(witness, { recursive: true, force: true });
  }
});

// A fresh install creates state/logs and state/backups. The snapshot directory first appears when a
// run needs it.
test("a sweep on a state root without a snapshots directory reports nothing", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-sweep-fresh-"));
  try {
    assert.deepEqual(sweepAbandonedSnapshots({ GROM_HOST_STATE_PATH: directory }), {
      removed: [],
      failures: [],
    });
    assert.equal(existsSync(join(directory, "snapshots")), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Cleanup can return EACCES for a UID mismatch or ENOTDIR for a misplaced file. Startup logs the
// failure, continues, and closes interrupted runs.
test("a snapshot parent that cannot be read is reported instead of failing the sweep", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-sweep-unreadable-"));
  try {
    writeFileSync(join(directory, "snapshots"), "not a directory");
    const sweep = sweepAbandonedSnapshots({ GROM_HOST_STATE_PATH: directory });
    assert.deepEqual(sweep.removed, []);
    assert.equal(sweep.failures.length, 1);
    assert.match((sweep.failures[0] as Error).message, /ENOTDIR/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Use two entries to show cleanup proceeds after an entry fails. Root bypasses the directory
// permissions, so exercise this case only where those permissions apply.
test("a sweep that cannot remove one entry still tries the rest", {
  skip: process.getuid?.() === 0,
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-sweep-locked-"));
  try {
    const environment = { GROM_HOST_STATE_PATH: directory };
    const first = createAnalysisSnapshotDirectory("grom-triage-snapshot-", environment);
    const second = createAnalysisSnapshotDirectory("grom-git-review-", environment);
    writeFileSync(join(first, "workspace"), "payload");
    writeFileSync(join(second, "workspace"), "payload");
    const parent = join(directory, "snapshots");
    chmodSync(parent, 0o500);
    try {
      const sweep = sweepAbandonedSnapshots(environment);
      assert.deepEqual(sweep.removed, []);
      assert.equal(sweep.failures.length, 2);
      assert.equal(existsSync(first), true);
      assert.equal(existsSync(second), true);
    } finally {
      chmodSync(parent, 0o700);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The snapshot target may not exist until the run starts. existsSync follows a dangling symlink and
// can miss the symlink itself.
test("a symlink whose target does not exist yet is resolved before both boundaries", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-dangling-link-"));
  try {
    const root = realpathSync(directory);
    mkdirSync(join(root, "snapshots"), { mode: 0o700 });
    symlinkSync(join(root, "snapshots", "grom.sqlite"), join(root, "grom.sqlite"));
    assert.throws(
      () => assertHostVisiblePath(join(root, "grom.sqlite"), root, "GROM database"),
      /outside the analysis snapshot parent/,
    );

    symlinkSync(join(root, "snapshots", "logs"), join(root, "logs"));
    assert.throws(
      () => assertHostVisiblePath(join(root, "logs", "pilot"), root, "GROM_LOG_DIRECTORY"),
      /outside the analysis snapshot parent/,
    );

    symlinkSync(join(tmpdir(), "grom-absent-backup.sqlite"), join(root, "backup.sqlite"));
    assert.doesNotThrow(() =>
      assertHostVisiblePath(
        join(root, "backup.sqlite"),
        root,
        "backup output",
        "outside-snapshots",
      ),
    );
    assert.throws(
      () => assertHostVisiblePath(join(root, "backup.sqlite"), root, "GROM database"),
      /inside GROM_HOST_STATE_PATH/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
