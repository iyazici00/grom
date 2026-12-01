import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, writeFileSync } from "node:fs";

export class StandSnapshotReservationChangedError extends Error {}

export class StandSnapshotReservationIdentityError extends Error {}

export class StandSnapshotWriteError extends Error {}

export function reserveStandSnapshot(path) {
  const descriptor = openSync(path, "wx", 0o600);
  try {
    const identity = fstatSync(descriptor, { bigint: true });
    return {
      path,
      descriptor,
      device: identity.dev,
      inode: identity.ino,
      closed: false,
    };
  } catch (error) {
    try {
      closeSync(descriptor);
    } catch {}
    throw new StandSnapshotReservationIdentityError(
      `stand snapshot reservation identity failed; placeholder retained at ${path}`,
      { cause: error },
    );
  }
}

export function commitStandSnapshot(reservation, content) {
  try {
    assertReservedPath(reservation);
    writeFileSync(reservation.descriptor, content);
    fsyncSync(reservation.descriptor);
    assertReservedPath(reservation);
  } catch (error) {
    if (error instanceof StandSnapshotReservationChangedError) throw error;
    throw new StandSnapshotWriteError("stand snapshot write failed", { cause: error });
  }
  closeReservation(reservation);
}

export function cleanupStandSnapshot(reservation) {
  closeReservation(reservation);
}

function assertReservedPath(reservation) {
  if (reservation.closed || !pathMatchesReservation(reservation)) {
    throw new StandSnapshotReservationChangedError("stand snapshot reservation changed");
  }
}

function pathMatchesReservation(reservation) {
  try {
    const identity = lstatSync(reservation.path, { bigint: true });
    return identity.dev === reservation.device && identity.ino === reservation.inode;
  } catch {
    return false;
  }
}

function closeReservation(reservation) {
  if (reservation.closed) return;
  closeSync(reservation.descriptor);
  reservation.closed = true;
}
