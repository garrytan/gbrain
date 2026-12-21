---
kind: fix
---
Passing an empty string for remove_link link_type over MCP, gbrain call, gbrain unlink, or direct handlers now targets untyped edges only instead of being coerced to omitted and deleting every link, dated transition, and links-fence row between the two pages. Empty or whitespace link_source, whitespace link_type, and null values on remove_link fail closed with invalid_params, and destructive source_id and household_replace selectors (delete_page, entity_identity_unlink, code_traversal_cache_clear, delete_skill, household_replace) reject explicit empty strings and null instead of falling back to the ambient source or widening replacement. Omitting a selector keeps its documented wildcard or ambient-source default, and read operations keep absent-idiom tolerance.
