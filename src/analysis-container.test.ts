import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AnalysisContainerNotStartedError,
  analysisContainerMemoryBytes,
  analysisContainerProcessFloorBytes,
  analysisContainerTmpBytes,
  dockerCallDiagnostic,
  maxAnalysisWorkspaceBytes,
  runAnalysisContainer,
  settleOwnedContainers,
} from "./analysis-container.js";

function request(maxBytes: number, snapshotPath: string) {
  return {
    image: `grom-compute@sha256:${"a".repeat(64)}`,
    snapshotPath,
    command: ["/bin/sh", "-lc", "true"],
    environmentSource: {},
    allowedEnvironmentNames: [],
    forbiddenCredentialValues: [],
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    writableWorkspace: { maxBytes },
  } as const;
}

// A workspace tmpfs counts against the container's memory cgroup. Reject a size near the memory
// limit before launch to avoid an OOM kill during analysis.
test("a writable workspace larger than the analysis container can hold is refused before start", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-workspace-limit-"));
  try {
    assert.equal(
      maxAnalysisWorkspaceBytes + analysisContainerTmpBytes + analysisContainerProcessFloorBytes,
      analysisContainerMemoryBytes,
    );
    await assert.rejects(
      runAnalysisContainer(request(maxAnalysisWorkspaceBytes + 1, directory)),
      (error: unknown) =>
        error instanceof AnalysisContainerNotStartedError &&
        error.message === "analysis writable workspace limit is invalid",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeDocker(listings: readonly ({ ids: readonly string[] } | { failure: string })[]) {
  let clock = 0;
  let calls = 0;
  const removed: string[] = [];
  return {
    removed,
    elapsed: () => clock,
    docker: {
      list: (timeoutMs: number) => {
        const listing = listings[Math.min(calls, listings.length - 1)];
        calls += 1;
        assert.ok(listing !== undefined);
        if (!("ids" in listing)) clock += timeoutMs;
        return "ids" in listing
          ? { ok: true as const, ids: listing.ids }
          : { ok: false as const, diagnostic: listing.failure };
      },
      remove: (id: string) => {
        removed.push(id);
      },
      sleep: (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    },
  };
}

// GitHub treats a webhook as failed after 10 seconds without a response, and cleanup can block the
// event loop.
test("cleanup against a hanging docker gives up within the webhook response window", () => {
  const { docker, elapsed } = fakeDocker([
    { failure: "status=none signal=sigterm code=etimedout" },
  ]);
  assert.throws(() => settleOwnedContainers(docker), /analysis container cleanup failed/u);
  assert.ok(elapsed() < 10_000, `cleanup blocked for ${String(elapsed())} ms`);
});

// A hung docker container ls during cleanup can discard a completed review.
test("a single failed ownership listing during cleanup does not fail a finished run", () => {
  const { docker, removed } = fakeDocker([
    { failure: "status=none signal=sigterm code=etimedout" },
    { ids: ["c".repeat(64)] },
    { ids: [] },
  ]);
  settleOwnedContainers(docker);
  assert.deepEqual(removed, ["c".repeat(64)]);
});

test("cleanup that never confirms removal fails with the docker call diagnostic", () => {
  const { docker } = fakeDocker([{ failure: "status=none signal=sigterm code=etimedout" }]);
  assert.throws(
    () => settleOwnedContainers(docker),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof AnalysisContainerNotStartedError) &&
      error.message ===
        "analysis container cleanup failed: status=none signal=sigterm code=etimedout",
  );
});

test("a container that outlives every removal request fails cleanup with its count", () => {
  const { docker, removed } = fakeDocker([{ ids: ["d".repeat(64)] }]);
  assert.throws(
    () => settleOwnedContainers(docker),
    /^Error: analysis container cleanup failed: remaining=1$/u,
  );
  assert.ok(removed.length > 1);
  assert.ok(removed.every((id) => id === "d".repeat(64)));
});

test("a removal that failed once is requested again while the container stays listed", () => {
  const { docker, removed } = fakeDocker([
    { ids: ["e".repeat(64)] },
    { ids: ["e".repeat(64)] },
    { ids: [] },
  ]);
  settleOwnedContainers(docker);
  assert.deepEqual(removed, ["e".repeat(64), "e".repeat(64)]);
});

test("cleanup after creation used up its budget still removes the created container", () => {
  const { docker, removed } = fakeDocker([{ ids: ["f".repeat(64)] }, { ids: [] }]);
  settleOwnedContainers(docker, -1);
  assert.deepEqual(removed, ["f".repeat(64)]);
});

test("cleanup past its creation budget blocks for at most one docker call", () => {
  const { docker, elapsed } = fakeDocker([
    { failure: "status=none signal=sigterm code=etimedout" },
  ]);
  assert.throws(() => settleOwnedContainers(docker, -1), /analysis container cleanup failed/u);
  assert.ok(elapsed() <= 5_000, `cleanup blocked for ${String(elapsed())} ms`);
});

test("a docker call diagnostic separates a timeout from a daemon refusal", () => {
  assert.equal(
    dockerCallDiagnostic({
      status: null,
      signal: "SIGTERM",
      error: Object.assign(new Error("spawnSync docker ETIMEDOUT"), { code: "ETIMEDOUT" }),
    }),
    "status=none signal=sigterm code=etimedout",
  );
  assert.equal(dockerCallDiagnostic({ status: 1, signal: null }), "status=1 signal=none code=none");
});
