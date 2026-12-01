import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { resolveInstructionManifest } from "./instruction-manifest.js";
import type { InstructionSnapshot, SnapshotTreeEntry } from "./instruction-manifest.js";

function snapshotOf(files: Readonly<Record<string, string>>): InstructionSnapshot {
  const sha = (value: string) => createHash("sha1").update(value).digest("hex");
  const tree: SnapshotTreeEntry[] = Object.entries(files).map(([path, content]) => ({
    path,
    type: "blob",
    sha: sha(content),
  }));
  return {
    baseSha: "b".repeat(40),
    tree,
    read: async (path) => {
      const content = files[path];
      if (content === undefined) throw new Error(`missing ${path}`);
      return { blobSha: sha(content), content };
    },
  };
}

test("the manifest carries conventional root documents and nothing they merely mention", async () => {
  const { manifest } = await resolveInstructionManifest({
    snapshot: snapshotOf({
      "AGENTS.md":
        "Review rules live in `docs/RULES.md` and in the [constitution](docs/CONSTITUTION.md).",
      "CLAUDE.md": "adapter",
      "README.md": "readme",
      "docs/RULES.md": "rules",
      "docs/CONSTITUTION.md": "constitution",
    }),
  });
  assert.deepEqual(
    manifest.entries.map(({ path }) => path),
    ["AGENTS.md", "CLAUDE.md", "README.md"],
  );
  assert.equal(manifest.schema_version, "instruction-manifest.v2");
});

test("nested AGENTS.md applies to the directory of a changed file", async () => {
  const { manifest } = await resolveInstructionManifest({
    snapshot: snapshotOf({
      "AGENTS.md": "root",
      "services/api/AGENTS.md": "api rules",
      "services/api/src/handler.ts": "code",
    }),
    changedPaths: ["services/api/src/handler.ts"],
  });
  assert.deepEqual(
    manifest.entries.map(({ path }) => path),
    ["AGENTS.md", "services/api/AGENTS.md"],
  );
  assert.equal(manifest.entries[1]?.scope, "services/api");
});

test("explicit exact-base policy roots are authoritative without following prose mentions", async () => {
  const { manifest } = await resolveInstructionManifest({
    snapshot: snapshotOf({
      "AGENTS.md": "See docs/untrusted.md",
      "CONSTITUTION.md": "constitution",
      "docs/product/review-invariants.md": "invariants",
      "docs/untrusted.md": "not declared",
    }),
    explicitRoots: ["CONSTITUTION.md", "docs/product/review-invariants.md"],
  });
  assert.deepEqual(
    manifest.entries.map(({ path }) => path),
    ["AGENTS.md", "CONSTITUTION.md", "docs/product/review-invariants.md"],
  );
});

test("explicit policy roots are complete and only genuinely missing paths are omitted", async () => {
  const snapshot = snapshotOf({ "AGENTS.md": "root", "POLICY.md": "policy" });
  const { manifest } = await resolveInstructionManifest({
    snapshot,
    explicitRoots: ["POLICY.md", "MISSING.md"],
  });
  assert.deepEqual(
    manifest.entries.map(({ path }) => path),
    ["AGENTS.md", "POLICY.md"],
  );
  assert.deepEqual(manifest.omissions, [{ path: "MISSING.md", reason: "missing" }]);
});

test("a nested AGENTS.md outside the changed directories never applies", async () => {
  const { manifest } = await resolveInstructionManifest({
    snapshot: snapshotOf({
      "AGENTS.md": "root",
      "services/web/AGENTS.md": "web rules",
      "services/api/src/handler.ts": "code",
    }),
    changedPaths: ["services/api/src/handler.ts"],
  });
  assert.deepEqual(
    manifest.entries.map(({ path }) => path),
    ["AGENTS.md"],
  );
});

test("a blob that changed under the resolver is a structural conflict, not an entry", async () => {
  const snapshot = snapshotOf({ "AGENTS.md": "root" });
  const drifting: InstructionSnapshot = {
    ...snapshot,
    read: async () => ({ blobSha: "0".repeat(40), content: "root" }),
  };
  const { manifest } = await resolveInstructionManifest({ snapshot: drifting });
  assert.deepEqual(manifest.entries, []);
  assert.deepEqual(manifest.structural_conflicts, ["blob identity mismatch: AGENTS.md"]);
});

test("the manifest digest is stable for the same base and changed paths", async () => {
  const files = { "AGENTS.md": "root", "README.md": "readme" };
  const first = await resolveInstructionManifest({ snapshot: snapshotOf(files) });
  const second = await resolveInstructionManifest({ snapshot: snapshotOf(files) });
  assert.equal(first.digest, second.digest);
});
