## Summary

<!-- Describe what observable behavior changed and why. -->

## Related Issue

<!-- Fixes #... -->

## Checklist

- [ ] Commits are signed off with `git commit -s` (DCO)
- [ ] `npm run agent:check && npm test && npm run lint && npm run format:check` pass
- [ ] Container boundary test (`npm run test:security-container`) passes (if Docker/sandbox files changed)
- [ ] Evaluated with `npm run stand` (if prompts, context assembly, budgets, or models changed)
- [ ] Changes comply with `CONSTITUTION.md` and `docs/product/review-invariants.md`
- [ ] Documentation / schemas / fixtures updated where applicable
