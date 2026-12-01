import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

type Corpus = {
  readonly version: number;
  readonly cases: readonly {
    readonly id: string;
    readonly repository: string;
    readonly base_sha: string;
    readonly faulty_head_sha: string;
    readonly fixed_head_sha?: string;
    readonly minimum_changed_files?: number;
    readonly minimum_diff_bytes?: number;
    readonly required_observations: readonly {
      readonly source: string;
      readonly provenance_class: string;
    }[];
    readonly fixed_required_observations?: readonly {
      readonly source: string;
      readonly provenance_class: string;
    }[];
    readonly required_finding_terms: readonly (readonly string[])[];
    readonly forbidden_finding_terms?: readonly (readonly string[])[];
  }[];
};

const sha = /^[a-f0-9]{40}$/u;

test("repo-wide eval corpus has exact revisions, semantic oracles and clean twins", () => {
  const corpus = JSON.parse(
    readFileSync(new URL("../fixtures/stand/corpus.v1.json", import.meta.url), "utf8"),
  ) as Corpus;
  assert.equal(corpus.version, 1);
  assert.ok(corpus.cases.length >= 1);
  assert.equal(new Set(corpus.cases.map(({ id }) => id)).size, corpus.cases.length);
  assert.deepEqual(
    corpus.cases
      .filter(({ minimum_changed_files, minimum_diff_bytes }) =>
        [minimum_changed_files, minimum_diff_bytes].some((value) => value !== undefined),
      )
      .map(({ id }) => id),
    ["large-generated-runtime-regression"],
  );
  for (const item of corpus.cases) {
    assert.match(item.repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
    assert.match(item.base_sha, sha);
    assert.match(item.faulty_head_sha, sha);
    if (item.fixed_head_sha !== undefined) assert.match(item.fixed_head_sha, sha);
    if (item.fixed_head_sha !== undefined) {
      assert.ok(item.fixed_required_observations !== undefined);
    }
    if (item.minimum_changed_files !== undefined) {
      assert.ok(item.minimum_changed_files > 3_000);
      assert.ok((item.minimum_diff_bytes ?? 0) > 32 * 1024 * 1024);
    }
    assert.ok(item.required_observations.length > 0);
    for (const observation of item.required_observations) {
      assert.ok(observation.source.length > 0);
      assert.equal(observation.provenance_class, "repository_observation");
    }
    for (const observation of item.fixed_required_observations ?? []) {
      assert.ok(observation.source.length > 0);
      assert.equal(observation.provenance_class, "repository_observation");
    }
    for (const terms of [...item.required_finding_terms, ...(item.forbidden_finding_terms ?? [])]) {
      assert.ok(terms.length >= 2);
      assert.ok(terms.every((term) => term.length > 0));
      assert.ok(terms.every((term) => term.split("|").every((part) => part.length > 0)));
    }
  }
});
