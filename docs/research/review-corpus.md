# Reproducible Code Review Systems Corpus

This corpus is developer and research tooling for evidence-based architecture audits—not part of GROM's runtime or policy authority.

Its single versioned index is [`review-systems.v1.json`](review-systems.v1.json). For open-source implementations, the index pins the canonical upstream URL, full commit SHA, license boundary, verification date, and specific mechanisms studied. For closed products, only official documentation URLs and evidence boundaries are recorded.

## Materialization

```sh
node scripts/materialize-review-corpus.mjs --destination=/absolute/local/cache
```

Select specific entries by repeating `--only=<id>`. The script performs only `git init`, pinned `fetch`, and detached checkout with `GIT_LFS_SKIP_SMUDGE=1`: dependencies are never installed, upstream code is never executed, and no credentials are passed. Existing directories are verified for matching origin, commit SHA, and clean working tree; mismatches abort with an error. Explicit `--refresh` moves only a clean checkout with the expected origin to an updated pinned SHA. Failed revisions never overwrite the previous checkout, and incomplete directories are cleaned up. Errors on one source never mask others—the traversal finishes and exits non-zero with a summary of all failures.

Corpus updates go through ordinary PRs with inspectable manifest diffs; revisions are never auto-bumped. Entries are added when a concrete GROM hypothesis requires an upstream mechanism with verifiable provenance and license boundaries, and removed when no longer relevant or reproducible. Full vendor copies of third-party repositories or closed documentation are never committed.
