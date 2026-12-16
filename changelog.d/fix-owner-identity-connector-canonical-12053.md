**Keep owner identity on the owner's person page when a connector copy is group canonical and honor home-source canonicals on dedupe confirm joins.**

### Fixed
- Treated identity groups whose canonical page sits in an excluded connector source as transparent during owner copy-stub filtering so `canonical_page` and `redirect_to` pointers still resolve the owner's person page while non-connector external canonicals continue to fail closed (Fixes #12053, contributed by @thebergerking91).
- Reconciled `dedupe:confirm` canonical selection in `applyIdentityDecisions` across all confirmed decisions in a group, preferring a canonical in `home_source_id` and then the newest decision on both incremental `--join` writes and full rebuilds without demoting canonicals written by other actors.
- Updated `gbrain dedupe confirm` to report the effective materialized canonical from `entity_identities` in both text and JSON output.
