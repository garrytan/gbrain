---
important: regression
---
**Preserve managed-persistence `relative_path` bindings so disjoint sparse-sibling `gbrain git commit-push` works on monorepo brains.**

### Fixed
- **Managed-persistence dual-root monorepo support in `gbrain git commit-push`** — Propagated `relative_path` from `persistence_source_bindings` through `listManagedRootBindings()`, `canonicalManagedRoots()`, and `registeredManagedRootRecords()` (aggregating multi-source `relative_paths` fail-closed when multiple sources share one worktree root), preserved existing wider protection during uncommitted SQL transactions so rolled-back or crashed rebinds cannot narrow on-disk scope before commit, and added zero-reconfiguration upgrade compatibility that automatically refreshes legacy `managed-roots/*.json` records from the local brain once to verify the complete binding snapshot before admitting disjoint sibling operations (failing closed if the brain cannot confirm or if any whole-repo source exists). Whole-repo sources, mixed root+subdir layouts, offline/unverified legacy records, ambient working-directory runs, `--pending`, nested or enclosing clones, and every named, renamed, or unpushed touch to any protected brain subtree continue to fail closed with `checkout_not_a_source`.
