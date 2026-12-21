---
bump: patch
important: data-loss
---

**Preserve Life Chronicle events, timeline entries, and derived-generation bindings across page renames.**

### Fixed
- Re-keyed `chronicle_page_state` (by slug and `page_id`), live extractor-owned Life Chronicle event `frontmatter.event.depth` (with synchronized `content_hash`, `event_hashes`, and `identity_hash` under `withTrustKeep`), and `derived_generations` (`chronicle_event`, `fact_fence`, `take_fence`, and `extracted_facts`, plus `derived_generation_attempts` and `derived_generation_activations`) during `moveSlugBindings` and `movePageIdReferences` so renaming a page no longer causes the next chronicle cycle to retire its events via `originGone`, while leaving `atom` lineage, retired historical events, and operator-edited events untouched (#13022, contributed by @DaCal90).
