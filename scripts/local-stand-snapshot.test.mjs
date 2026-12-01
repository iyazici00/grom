import assert from "node:assert/strict";
import { closeSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cleanupStandSnapshot,
  commitStandSnapshot,
  reserveStandSnapshot,
  StandSnapshotReservationChangedError,
  StandSnapshotWriteError,
} from "./local-stand-snapshot.mjs";

test("stand snapshot commit keeps the exclusive inode reservation", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-stand-snapshot-"));
  try {
    const path = join(directory, "snapshot.json");
    const reservation = reserveStandSnapshot(path);

    commitStandSnapshot(reservation, '{"result":"accepted"}');

    assert.equal(readFileSync(path, "utf8"), '{"result":"accepted"}');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stand snapshot never writes to or removes a replaced path", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-stand-snapshot-"));
  try {
    const path = join(directory, "snapshot.json");
    const reservation = reserveStandSnapshot(path);
    rmSync(path);
    writeFileSync(path, "replacement");

    assert.throws(
      () => commitStandSnapshot(reservation, "model output"),
      StandSnapshotReservationChangedError,
    );
    cleanupStandSnapshot(reservation);

    assert.equal(readFileSync(path, "utf8"), "replacement");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stand snapshot cleanup retains its unchanged placeholder for manual recovery", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-stand-snapshot-"));
  try {
    const path = join(directory, "snapshot.json");
    const reservation = reserveStandSnapshot(path);

    cleanupStandSnapshot(reservation);

    assert.equal(readFileSync(path, "utf8"), "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stand snapshot distinguishes an I/O failure from a replaced reservation", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-stand-snapshot-"));
  try {
    const path = join(directory, "snapshot.json");
    const reservation = reserveStandSnapshot(path);
    closeSync(reservation.descriptor);

    assert.throws(() => commitStandSnapshot(reservation, "model output"), StandSnapshotWriteError);

    reservation.closed = true;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
