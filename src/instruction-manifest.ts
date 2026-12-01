import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { JsonValue } from "./engines/contract.js";
import { digestJson } from "./engines/contract.js";

export interface SnapshotTreeEntry {
  readonly path: string;
  readonly type: "blob" | "tree";
  readonly sha: string;
  readonly mode?: "040000" | "100644" | "100755" | "120000" | undefined;
}

export interface InstructionSnapshot {
  readonly baseSha: string;
  readonly tree: readonly SnapshotTreeEntry[];
  read(path: string): Promise<{ readonly blobSha: string; readonly content: string }>;
}

interface InstructionManifestEntry {
  readonly path: string;
  readonly blob_sha: string;
  readonly content_digest: string;
  readonly content: string;
  readonly scope: string;
}

export interface InstructionManifest {
  readonly schema_version: "instruction-manifest.v2";
  readonly base_sha: string;
  readonly entries: readonly InstructionManifestEntry[];
  readonly omissions: readonly {
    readonly path: string;
    readonly reason: "missing";
  }[];
  readonly structural_conflicts: readonly string[];
}

const rootSeeds = ["AGENTS.md", "CLAUDE.md", "README.md", "CONTRIBUTING.md"] as const;

function rawDigest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/**
 * AGENTS.md convention: rules from the directory nearest to a changed file apply to it.
 * This is an explicit author declaration, not a guess from text, so walking up the tree stays.
 */
function nestedAgentPaths(
  tree: readonly SnapshotTreeEntry[],
  changedPaths: readonly string[],
): string[] {
  const available = new Set(tree.filter(({ type }) => type === "blob").map(({ path }) => path));
  const result = new Set<string>();
  for (const changed of changedPaths) {
    let directory = posix.dirname(changed);
    while (directory !== ".") {
      const candidate = posix.join(directory, "AGENTS.md");
      if (available.has(candidate)) result.add(candidate);
      directory = posix.dirname(directory);
    }
  }
  return [...result].sort();
}

/**
 * The manifest is the conventional root documents plus nested `AGENTS.md` files of changed paths.
 * The model requests everything else itself through context selection: guessing from name
 * mentions in text is unsafe, since "the rules live in X" and "the spec lives in Y" look the same to a parser.
 */
export async function resolveInstructionManifest(input: {
  readonly snapshot: InstructionSnapshot;
  readonly changedPaths?: readonly string[];
  readonly explicitRoots?: readonly string[];
}): Promise<{ readonly manifest: InstructionManifest; readonly digest: string }> {
  const blobs = new Map(
    input.snapshot.tree.filter(({ type }) => type === "blob").map((entry) => [entry.path, entry]),
  );
  const structuralConflicts: string[] = [];
  const seeds = [
    ...rootSeeds.filter((path) => blobs.has(path)),
    ...nestedAgentPaths(input.snapshot.tree, input.changedPaths ?? []),
    ...(input.explicitRoots ?? []),
  ];
  const entries: InstructionManifestEntry[] = [];
  const omissions: Array<InstructionManifest["omissions"][number]> = [];
  for (const path of [...new Set(seeds)]) {
    const treeEntry = blobs.get(path);
    if (!treeEntry) {
      omissions.push({ path, reason: "missing" });
      continue;
    }
    const opened = await input.snapshot.read(path);
    if (opened.blobSha !== treeEntry.sha) {
      structuralConflicts.push(`blob identity mismatch: ${path}`);
      continue;
    }
    entries.push({
      path,
      blob_sha: opened.blobSha,
      content_digest: rawDigest(opened.content),
      content: opened.content,
      scope: path.endsWith("/AGENTS.md") ? posix.dirname(path) : "",
    });
  }
  const selectedCasePaths = new Map<string, string[]>();
  for (const { path } of entries) {
    const paths = selectedCasePaths.get(path.toLowerCase()) ?? [];
    paths.push(path);
    selectedCasePaths.set(path.toLowerCase(), paths);
  }
  structuralConflicts.push(
    ...[...selectedCasePaths.values()]
      .filter((paths) => paths.length > 1)
      .map((paths) => `case-colliding paths: ${paths.sort().join(", ")}`),
  );
  const manifest: InstructionManifest = Object.freeze({
    schema_version: "instruction-manifest.v2",
    base_sha: input.snapshot.baseSha,
    entries: Object.freeze(entries),
    omissions: Object.freeze(omissions),
    structural_conflicts: Object.freeze(structuralConflicts),
  });
  return { manifest, digest: digestJson(manifest as unknown as JsonValue) };
}
