import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const manifestPath = "docs/research/review-systems.v1.json";

test("research corpus pins every public source and keeps closed products as links", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    schema_version: string;
    open_implementations: Array<{
      id: string;
      name: string;
      checked_at: string;
      revision: string;
      upstream: string;
      source_kind: string;
      license: string;
      license_evidence: string;
      purpose: string;
    }>;
    closed_products: Array<{
      id: string;
      name: string;
      checked_at: string;
      official_sources: string[];
      evidence_boundary: string;
    }>;
  };
  assert.equal(manifest.schema_version, "grom-research-corpus.v1");
  assert.equal(manifest.open_implementations.length, 9);
  assert.equal(manifest.closed_products.length, 5);
  assert.equal(new Set(manifest.open_implementations.map(({ id }) => id)).size, 9);
  for (const source of manifest.open_implementations) {
    assert.ok(source.name.length > 0);
    assert.match(source.checked_at, /^\d{4}-\d{2}-\d{2}$/u);
    assert.match(source.revision, /^[0-9a-f]{40}$/u);
    assert.match(source.upstream, /^https:\/\/github\.com\/.+\.git$/u);
    assert.ok(source.source_kind.length > 0);
    assert.ok(source.license.length > 0);
    assert.match(source.license_evidence, /^https:\/\//u);
    assert.ok(source.purpose.length > 0);
  }
  for (const product of manifest.closed_products) {
    assert.ok(product.name.length > 0);
    assert.match(product.checked_at, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok(product.official_sources.length > 0);
    assert.ok(product.official_sources.every((url) => url.startsWith("https://")));
    assert.ok(product.evidence_boundary.length > 0);
  }
});

test("materializer rejects incomplete source evidence metadata", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-manifest-"));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    open_implementations: Array<Record<string, unknown>>;
    closed_products: Array<Record<string, unknown>>;
  };
  const missingPurpose = structuredClone(manifest);
  delete missingPurpose.open_implementations[0]?.purpose;
  const missingBoundary = structuredClone(manifest);
  delete missingBoundary.closed_products[0]?.evidence_boundary;
  const emptyLicense = structuredClone(manifest);
  if (emptyLicense.open_implementations[0]) emptyLicense.open_implementations[0].license = "";
  const invalidMechanisms = structuredClone(manifest);
  if (invalidMechanisms.open_implementations[0]) {
    invalidMechanisms.open_implementations[0].mechanisms = [null, 42];
  }
  const invalidOfficialUrl = structuredClone(manifest);
  if (invalidOfficialUrl.closed_products[0]) {
    invalidOfficialUrl.closed_products[0].official_sources = ["https://"];
  }
  for (const [name, invalid] of [
    ["open", missingPurpose],
    ["closed", missingBoundary],
    ["license", emptyLicense],
    ["mechanisms", invalidMechanisms],
    ["official-url", invalidOfficialUrl],
  ] as const) {
    const file = join(directory, `${name}.json`);
    writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() =>
      execFileSync(
        process.execPath,
        ["scripts/materialize-review-corpus.mjs", `--manifest=${file}`, "--check-manifest"],
        { encoding: "utf8", stdio: "pipe" },
      ),
    );
  }
  rmSync(directory, { recursive: true, force: true });
});

test("materializer validates an existing checkout without network or source execution", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-corpus-"));
  const sourceDirectory = join(directory, "source");
  const destination = join(directory, "materialized");
  mkdirSync(sourceDirectory);
  execFileSync("git", ["init", "--quiet"], { cwd: sourceDirectory });
  execFileSync("git", ["config", "user.email", "corpus@example.invalid"], {
    cwd: sourceDirectory,
  });
  execFileSync("git", ["config", "user.name", "Corpus test"], { cwd: sourceDirectory });
  execFileSync("git", ["commit", "--allow-empty", "--quiet", "-m", "fixture"], {
    cwd: sourceDirectory,
  });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: sourceDirectory,
    encoding: "utf8",
  }).trim();
  const testManifest = join(directory, "manifest.json");
  const upstream = "https://github.com/example/fixture.git";
  const fixture = {
    schema_version: "grom-research-corpus.v1",
    checked_at: "2026-09-03",
    open_implementations: [
      {
        id: "fixture",
        name: "Fixture",
        checked_at: "2026-09-03",
        upstream,
        revision,
        source_kind: "open_source",
        license: "MIT",
        license_evidence: "https://example.invalid/license",
        purpose: "test",
        mechanisms: ["test"],
      },
    ],
    closed_products: [],
  };
  writeFileSync(testManifest, JSON.stringify(fixture));
  const checkout = join(destination, "fixture");
  mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: checkout });
  execFileSync("git", ["remote", "add", "origin", upstream], {
    cwd: checkout,
  });
  execFileSync("git", ["fetch", "--quiet", sourceDirectory, revision], { cwd: checkout });
  execFileSync("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], { cwd: checkout });
  const output = execFileSync(
    process.execPath,
    [
      "scripts/materialize-review-corpus.mjs",
      `--manifest=${testManifest}`,
      `--destination=${destination}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(output, `fixture\tverified\t${revision}\n`);
  writeFileSync(join(checkout, "local-change"), "not pinned\n");
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        "scripts/materialize-review-corpus.mjs",
        `--manifest=${testManifest}`,
        `--destination=${destination}`,
      ],
      { encoding: "utf8", stdio: "pipe" },
    ),
  );
  const fixtureSource = fixture.open_implementations[0];
  assert.ok(fixtureSource);
  fixture.open_implementations.push({ ...fixtureSource, id: "fixture-two" });
  writeFileSync(testManifest, JSON.stringify(fixture));
  const secondCheckout = join(destination, "fixture-two");
  mkdirSync(secondCheckout);
  execFileSync("git", ["init", "--quiet"], { cwd: secondCheckout });
  execFileSync("git", ["remote", "add", "origin", upstream], { cwd: secondCheckout });
  execFileSync("git", ["fetch", "--quiet", sourceDirectory, revision], {
    cwd: secondCheckout,
  });
  execFileSync("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], {
    cwd: secondCheckout,
  });
  execFileSync("git", ["remote", "set-url", "origin", "https://github.com/example/other.git"], {
    cwd: secondCheckout,
  });
  const guardedRefresh = spawnSync(
    process.execPath,
    [
      "scripts/materialize-review-corpus.mjs",
      `--manifest=${testManifest}`,
      `--destination=${destination}`,
      "--refresh",
    ],
    { encoding: "utf8" },
  );
  assert.equal(guardedRefresh.status, 1);
  assert.match(
    guardedRefresh.stderr,
    /fixture: refusing to refresh a checkout with local changes/u,
  );
  assert.match(guardedRefresh.stderr, /fixture-two: refusing to refresh unexpected origin/u);
  execFileSync("git", ["remote", "set-url", "origin", upstream], { cwd: secondCheckout });
  const partial = spawnSync(
    process.execPath,
    [
      "scripts/materialize-review-corpus.mjs",
      `--manifest=${testManifest}`,
      `--destination=${destination}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /fixture: checkout contains local changes/u);
  assert.equal(partial.stdout, `fixture-two\tverified\t${revision}\n`);
  rmSync(directory, { recursive: true, force: true });
});
