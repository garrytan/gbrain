---
important: regression
---
**Routine memory writes, page edits, and tool discovery now emit `destructiveHint` as `false` in MCP tool annotations so approval-gated clients no longer deadlock on normal writes.**

### Fixed
- Reclassified routine versioned and additive memory operations — including `remember`, `put_page`, `put_pages`, `capture`, `edit_page`, `commit_page_upload`, `correct`, `request_tools`, `add_link`, `confirm_memory`, `extract_facts`, `extract_entities`, `ontology_propose`, `restore_page`, `think`, `questions_pin`, `questions_refresh`, `log_action`, `household_add`, `household_mark`, `propose_decide`, and workflow/sync/job submission ops — to emit explicit `destructiveHint` as `false` in both `OP_DESTRUCTIVE` and curated inline MCP annotations.
- Preserved explicit `destructiveHint` as `true` strictly for genuinely destructive, removal, cancellation, revocation, undo/revert, policy-override, cache-wipe, and migration operations (including `delete_page`, `purge_deleted_pages`, `forget`, `forget_fact`, `purge_fact`, `unpurge_page`, `delete_skill`, `sources_remove`, and `extraction_review`).
- Regenerated the MCP operation manifest and tool reference docs, and added regression assertions covering both live operations and the cold-start manifest across the default starter surface.
