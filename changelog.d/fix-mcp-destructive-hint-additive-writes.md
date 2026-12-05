---
important: regression
---
**Routine memory writes, page edits, and tool discovery now emit `destructiveHint` as `false` in MCP tool annotations so approval-gated clients no longer deadlock on normal writes.**

### Fixed
- Reclassified routine versioned and additive memory operations — including `remember`, `put_page`, `put_pages`, `capture`, `edit_page`, `commit_page_upload`, `correct`, `request_tools`, `add_link`, `confirm_memory`, `extract_facts`, `extract_entities`, `ontology_propose`, `restore_page`, `think`, `questions_pin`, `questions_refresh`, `propose_decide`, `sources_add`, `put_skill`, `import_skill_proposal`, `takes_update`, `takes_supersede`, `sync_brain_skills`, `connector_sync`, `chronicle_backfill`, `submit_agent`, `run_onboard`, `run_skillopt`, and `entity_identity_link` — to emit explicit `destructiveHint` as `false` in both `OP_DESTRUCTIVE` and curated inline MCP annotations.
- Preserved explicit `destructiveHint` as `true` for genuinely destructive, irreversible, unversioned-overwrite, removal, cancellation, revocation, spend-reversal, undo/revert, page-deleting sync/job, policy-override, cache-wipe, and migration operations (including `delete_page`, `purge_deleted_pages`, `forget`, `forget_fact`, `purge_fact`, `unpurge_page`, `delete_skill`, `sources_remove`, `extraction_review`, `log_action`, `put_raw_data`, `file_upload`, `file_register`, `sync_brain`, `submit_job`, `retry_job`, `resume_job`, `replay_job`, `takes_rebuild`, `join_brain`, `household_add`, and `household_mark`).
- Regenerated the MCP operation manifest and tool reference docs, added an upgrade notice superseding the earlier annotation posture, and added regression assertions covering both live operations and the cold-start manifest across the default starter surface.

<!-- behavior-change: mcp_destructive_hint_additive_writes_gst5199 -->
