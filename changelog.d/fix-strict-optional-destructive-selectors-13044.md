---
important: data-loss
---
**Preserve independent link_type and link_source selectors on remove_link and reject empty or null destructive optional parameters (#13044).**

### Fixed
- Added schema-level `strictOptional` metadata on `ParamDef` so `normalizeOptionalParams` preserves `""` and `null` and `findInvalidParam` rejects `null` on destructive optional selectors instead of coercing them to omitted.
- Preserved `link_type` (omitted for all types, `""` for untyped edges only, or exact type) and `link_source` (omitted for any provenance, exact source, or `invalid_params` on `""`, whitespace, or `null`) across `validate-params`, `remove_link`, `prepareManualLinkMutation`, `assertRemovalAttributable`, and SQL/Rust engine boundaries so a narrow deletion never widens to delete unrelated typed edges, dated transitions, or `## Links` fence rows.
- Marked `source_id` on `delete_page`, `entity_identity_unlink`, `code_traversal_cache_clear`, and `delete_skill`, plus `source_id`, `about`, and `role` on `household_replace`, as `strictOptional` with matching direct-handler null checks, while keeping read-operation absent-idiom normalization unchanged.

<!-- behavior-change: strict_optional_destructive_selectors_13044 -->
