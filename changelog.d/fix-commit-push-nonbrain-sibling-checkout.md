---
important: regression
---
**Admit disjoint non-brain paths in sibling checkouts sharing origin with a subdirectory-scoped canonical brain checkout.**

### Fixed
- **Subtree-disjoint sibling workspace publication in `gbrain git commit-push`** — When every registered canonical checkout sharing a normalized Git `origin` is scoped to strict brain subtrees (a registered subdirectory below its Git toplevel or non-root `gbrain.sourceRoot` entries), `gbrain git commit-push --path <sibling>` now admits commits, `--untrack`, `--dry-run`, `--push-only`, and `--pull` whose named paths, staged rename partners, and unpushed commits are strictly disjoint from all protected brain subtrees. Ambient working-directory runs without `--path`, `--pending`, clones nested inside a canonical root, whole-repo canonical checkouts, and any named, renamed, or unpushed path overlapping a protected brain subtree remain refused with `checkout_not_a_source`.
