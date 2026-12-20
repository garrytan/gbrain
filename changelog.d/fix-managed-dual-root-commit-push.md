---
important: regression
---
**Preserve managed-persistence `relative_path` bindings so disjoint sparse-sibling `gbrain git commit-push` works on monorepo brains.**

### Fixed
- **Managed-persistence dual-root monorepo support in `gbrain git commit-push`** — Propagated `relative_path` from `persistence_source_bindings` through `listManagedRootBindings()`, `canonicalManagedRoots()`, and `registeredManagedRootRecords()` (aggregating multi-source `relative_paths` fail-closed when multiple sources share one worktree root), and added zero-reconfiguration upgrade compatibility for already-written `managed-roots/*.json` records lacking `relative_path` when an unbound companion subdirectory record on the same canonical toplevel, `source_id`, `source_incarnation`, and `brain_id` unambiguously proves one strict subdirectory. Whole-repo sources, mixed root+subdir layouts, missing or ambiguous companions, ambient working-directory runs, `--pending`, nested or enclosing clones, and every named, renamed, or unpushed touch to any protected brain subtree continue to fail closed with `checkout_not_a_source`.
