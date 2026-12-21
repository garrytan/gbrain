---
bump: patch
important: data-loss
---

**Preserve Life Chronicle events, timeline entries, and derived-generation bindings across page renames.**

### Fixed
- Re-keyed `chronicle_page_state` (by slug and `page_id`) and `derived_generations` (`chronicle_event`, `fact_fence`, `take_fence`, and `extracted_facts`, plus `derived_generation_attempts` and `derived_generation_activations`) during `moveSlugBindings` and `movePageIdReferences`, and updated chronicle, doctor, and remote visibility readers to resolve renamed `event.depth` origins through `derived_generations`, `chronicle_page_state`, `slug_aliases`, and `slug_rename_history` without mutating `life/events/*` `pages` rows, so renaming a depth page preserves events, timeline projections, keyword searchability, belief-ledger certification, generation restore history, and remote privacy boundaries while leaving `atom` lineage, retired historical events, and operator-edited events untouched (#13022, contributed by @DaCal90).
