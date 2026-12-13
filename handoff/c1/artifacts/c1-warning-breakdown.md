# EMBER-c1-057: exact doctor warning breakdown

## TL;DR

**We learned that 316 versus314 is a net difference of2, not two literal extra checks: Rust has3 unique checks and omits1 PGLite-only check. You should describe all four branches, not invent a pair.**

**All189 Rust warnings reconcile exactly:17 warning checks from14 of the15 approved(b) entries +170 warning checks from all99 preserved entries +2 pre-existing direct-Postgres warnings (`rls`, `rls_event_trigger`). No warning is unassigned.** The fifteenth(b) entry, `git_convergence`, emits nothing on the rootless fixture. The two(a) entries add no warnings here.

The two RLS warnings were already in the inventory; their engine-proxy refusal count is0. Therefore the99-entry list is not an exhaustive list of old warnings. The99 entries emit219 total checks (170 warn,49 ok), not99 warnings.

**Scope correction:** pinned `5d22070b` contained unapproved capability-warning catches in both(a) entries:four checkout destinations in `git-writer.ts` and `rules_regression` source discovery. My initial reading treated earlier proposed fallbacks as approval; the owner clarified **no new masks for(a)**. Both catches/imports are now removed. I verified git-writer equals accepted14e042b, and rules retains only typed served reads plus the omitBodies fix. **No defensive(a) warning fallback remains.** The final committed `a406a0de` source includes both backouts. The new independently verified fresh capture confirms the same189-warning partition; no pending-proof qualifier remains.

## Final fresh proof, pins and evidence limits

**Final-head addendum:** final HEAD is `af36671a241ebe757cf3afe9bccc9a7433e19f83`: https://github.com/garrytan/gbrain/commit/af36671a241ebe757cf3afe9bccc9a7433e19f83 . The changes after a406a0de are test-only (including two further test-only lines after48a7dbe4). Verified `src`, `rust` (including README), and the generated plugin are byte-identical to proof pin `a406a0de4698899103a2c807de9a94d63c86dcac`. The fresh capture remains pinned to **a406a0de**, notaf36671a; no new execution, capture, or reproof is claimed. Existing a406 source links remain valid.

- Inventory source: `16960f75734f24195749ce864f87d55f2884d991`. Accepted base: `14e042b9becc2805645b8d56735c2d6373374c23`. Final audited source/capture head: `a406a0de4698899103a2c807de9a94d63c86dcac` (supersedes `5d22070b2d95363e265f9ddc0301d8397338b8bb`).
- Verified every one of the99 entry module files is byte-identical between inventory source and accepted base. The only production change in that interval is `src/core/persistence/soak-counters.ts`; its sole `readSoakCounters` doctor caller belongs to `sync_soak_counters`, not the99.
- From accepted base to final audited head:96/99 entry module files are unchanged; all99 entry run-function bodies and entry declarations are byte-identical. The remaining three entries share two edited modules, but their functions did not change (details below).
- Parsed all192 registry entries statically with the TypeScript parser; did not execute app imports. Mapped every warning through runtime inventory plus source. Resolved the duplicate `text_projection_readiness` declaration to `pgvector`: resident-only entry returns `[]` when an engine is connected (`projection-readiness.ts:158`).
- **Current proof is genuinely fresh at `a406a0de4698899103a2c807de9a94d63c86dcac`.** Read `/var/tmp/c1/057/run-truly-fresh.py`:unique `tempfile.mkdtemp` parent, `assert not home.exists()` before each arm, isolated scratch CWD/HOME and `bun --no-env-file`. Completed summary records final head. Rust/PGLite init both returned success. New doctor raw files were written **December 13, 2026 at 7:22:42 AM / 7:22:55 AM PST**. Verified engines `rust`/`pglite`, no filesystem-only fallback, Rust316 (126ok,189warn,solefail minions_migration), completefalse/exit1; PGLite314allok, completetrue/exit0.
- **Historical limitation retained:**old056 “final-fresh” capture used an existing Rust home and preceded5d22070b. That capture was not valid new-home proof. It is now superseded, not relabeled; the new independently created homes prove current counts. All189 warning names and exact17/170/2 groups were rechecked from the new raw files, not assumed from old totals.
- This audit made no source edits, test/suite/typecheck runs, owner-brain access, PR, Slack, push, or merge. Concurrent owner changes were observed and left untouched. README name lists were read from the pinned committed blob, not the mutable worktree; the owner’s subsequent direct scope ruling supersedes the earlier055 proposal. Supplementary worktree verification covers the specific git-writer and rules backouts below, not a full review of every concurrent owner edit.

## 316 versus 314: complete set difference

| Present only on | Check | Status | Owning entry | Source branch and observed reason |
|---|---|---|---|---|
| rust | `minions_migration` | fail | `minions_migration` | Unresolved 0.11.0 partial in the scratch migration ledger; schema complete, jobs smoke failed. Newer fresh-install stamps are explicitly not forward progress. PGLite ledger has 0.11.0 complete; no migration row emitted. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-runtime.ts#L219) |
| rust | `sync_failures` | warn | `stub_guard_24h` | checkRecordedSyncFailures SELECT from sources refuses raw_sql (sync-failures.ts:35), caught by existing runStubGuard catch. Empty successful PGLite diagnostics return null and emit no sync_failures row. This is part of preserved99, not a new route. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-audits.ts#L92) |
| rust | `transcript_secret_exposure` | warn | `transcript_secret_exposure` | Initial transcript page COUNT refuses raw_sql and existing catch emits unknown warning. PGLite successful count=0 returns null (:33) and emits no row. This is part of preserved99, not a new route. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/transcript-secrets.ts#L28) |
| pglite | `pglite_scale` | ok | `pgvector` | pgliteScaleCheck returns null for every non-PGLite engine. PGLite reports zero pages below1000. runPgvector pushes only a non-null scale result (schema-health.ts:70-71). [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/engine-fit.ts#L32) |

**Arithmetic:**313 shared names +3 Rust-only =316;313 shared +1 PGLite-only =314;3−1=net+2. `minions_migration` is the sole fail, not one of189 warnings. Its unresolved partial already appears at baseline inventory line11. `sync_failures` and `transcript_secret_exposure` are already counted in the170 preserved warnings; do not count them again.

The **new fresh-home** Rust migration ledger contains v0.11.0 `schema:complete`, `smoke:failed` (`gbrain jobs smoke`); the PGLite ledger contains v0.11.0 complete. `local-runtime.ts:145–168` excludes newer fresh-install stamps from forward progress; `:219–225` emits the fail. The migration smoke phase records child-command failure (`migrations/v0_11_0.ts:89–97`). This audit proves that recorded cause, not the child failure’s deeper queue cause; a separate scratch combined-branch proof owns that investigation.

## Exhaustive 189-warning partition

| Group | Registry entries | Warning checks | Other results |
|---|---:|---:|---|
| Approved(b) |15 (14 emit warnings) |17 |9 ok; git_convergence emits none |
| Preserved already-caught |99 |170 |49 ok |
| Other pre-existing |2 |2 |Direct Postgres singleton reads, not proxy refusals |
| Unassigned |0 |0 |None |
| Total | |**189** |Rust also has126 ok and1 fail |

### Approved 15(b), entry by entry

“Baseline threw” refers to the independent entry inventory, not the old whole CLI, which stopped earlier. Check names below are the exact saved fresh output.

| # | Approved registry entry | Baseline JSONL line / outcome | Exact fresh warning checks | Other fresh checks | Verified source |
|---:|---|---|---|---|---|
| 1 | `legacy_job_authority` | 111 / threw engine_capability_missing | `legacy_job_authority` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/legacy-job-authority.ts#L122) |
| 2 | `legacy_token_grant_shape` | 112 / threw engine_capability_missing | `legacy_token_grant_shape`, `legacy_token_grant_drift`, `legacy_token_null_scope` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/legacy-token-grants.ts#L30) |
| 3 | `unscoped_multi_user_token` | 114 / threw engine_capability_missing | `unscoped_multi_user_token` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/unscoped-multi-user-token.ts#L38) |
| 4 | `git_convergence` | 121 / threw engine_capability_missing | None (rootless:returns[]) | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/git-convergence.ts#L518) |
| 5 | `foreign_writers` | 123 / threw engine_capability_missing | `foreign_writers` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/foreign-writers.ts#L328) |
| 6 | `memory_proposals_pending` | 127 / threw engine_capability_missing | `memory_proposals_pending` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/memory-proposals.ts#L11) |
| 7 | `auto_chronicle` | 134 / threw engine_capability_missing | `auto_chronicle`, `chronicle_duplicate_events` | `chronicle_config_invalid`:ok, `auto_chronicle_default_on`:ok | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/auto-chronicle.ts#L55) |
| 8 | `wakeshift` | 136 / threw engine_capability_missing | `wakeshift` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/wakeshift.ts#L28) |
| 9 | `write_gate_hold_ambiguous` | 149 / threw engine_capability_missing | `write_gate_hold_ambiguous` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/write-gate-hold-ambiguous.ts#L17) |
| 10 | `skill_conformance` | 3 / returned | `skill_preconditions` | `skill_conformance`:ok, `skill_brain_first`:ok, `skills_manifest_integrity`:ok, `skill_currency`:ok | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/skill-group.ts#L144) |
| 11 | `memorable_relay_health` | 9 / returned | `memory_writeback` | `memorable_relay_health`:ok | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-runtime.ts#L55) |
| 12 | `cross_modal_modality_backfill` | 93 / returned | `cross_modal_modality_backfill` | `unified_multimodal_coverage`:ok | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/data-integrity.ts#L179) |
| 13 | `unattended_maintenance` | 106 / returned | `unattended_maintenance` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/unattended-maintenance.ts#L55) |
| 14 | `image_assets` | 116 / returned | `image_assets` | `ocr_health`:ok | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/queue-assets.ts#L190) |
| 15 | `local_edit_adoptions` | 179 / returned | `local_edit_adoptions` | — | [Run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-edit-adoptions.ts#L19) |

The17 expand beyond one warning per entry because the token entry emits three warnings and Chronicle emits two. `git_convergence` contributes zero here:served root discovery finds no roots, so both convergence/marker helpers return null. This does not prove its deeper SQL evidence is served. Disabled unified multimodal and independent OCR remain genuinely ok.

### Other 99: complete entry-to-warning mapping

Every warning name below has exactly the same name, status, message, and details as the old inventory. This is verified for all170, not sampled. All219 returned checks retain name/status/message/details except three expected run-specific fields: `queue_health.details.oldest_age_seconds`156→7; `backup_coverage.details.checked_at`; and the scratch path in `autopilot_lock_scope.message`. CLI rendering also adds legacy fix metadata missing from the direct-entry capture;48 existing warning rows gain only `fix_unavailable_reason:"unstructured"`, through unchanged `finalizeCheckFixes` (`check-fix.ts:146–152`). Do not mistake those renderer additions for new diagnostic routes.

| # | Preserved registry entry | Baseline line / proxy events | Exact fresh warning checks | Count | Source |
|---:|---|---|---|---:|---|
| 1 | `retrieval_reflex_health` | 2 / 1 | `retrieval_reflex_health` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/skill-group.ts#L106) |
| 2 | `connectors` | 10 / 2 | `dream_paid_loop` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-runtime.ts#L81) |
| 3 | `stub_guard_24h` | 13 / 2 | `sync_failures` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-audits.ts#L35) |
| 4 | `malformed_path_pages` | 14 / 3 | `extract_health`, `atom_provenance_drift` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/local-audits.ts#L135) |
| 5 | `persistence_capacity` | 29 / 1 | `persistence_capacity` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/ops-sections.ts#L28) |
| 6 | `persistence_terminal_failures` | 30 / 1 | `persistence_terminal_failures` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/ops-sections.ts#L42) |
| 7 | `managed_sync_not_moving` | 31 / 1 | `managed_sync_not_moving` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/managed-sync-movement.ts#L51) |
| 8 | `managed_sync_blocked` | 32 / 1 | `managed_sync_blocked` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/managed-sync-blocked.ts#L19) |
| 9 | `sync_admission_restricted` | 33 / 1 | `sync_admission_restricted` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/sync-admission.ts#L17) |
| 10 | `persistence_compaction` | 34 / 1 | `persistence_compaction` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/ops-sections.ts#L58) |
| 11 | `serve_build_drift` | 36 / 1 | `serve_build_drift` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/persistence-consumers.ts#L161) |
| 12 | `schema_pack_consistency` | 37 / 1 | `schema_pack_consistency` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/ops-sections.ts#L72) |
| 13 | `links_extraction_lag` | 39 / 2 | `links_extraction_lag` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/sync-search.ts#L122) |
| 14 | `pgvector` | 42 / 9 | `pgvector`, `pages_upsert_arbiter`, `text_projection_readiness`, `persistence_counter_drift`, `parked_effects`, `worktree_refresh_stuck`, `managed_guard_schema_drift`, `publication_refusals`, `links_link_source_check` | 9 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/schema-health.ts#L36) |
| 15 | `derived_visibility` | 43 / 1 | `derived_visibility` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/graph-health.ts#L318) |
| 16 | `git_index_lag` | 44 / 1 | `git_index_lag` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/git-index-lag.ts#L27) |
| 17 | `db_ahead_of_git` | 45 / 1 | `db_ahead_of_git` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/db-ahead-of-git.ts#L65) |
| 18 | `strict_facts_outside_git` | 46 / 1 | `strict_facts_outside_git` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/strict-facts-outside-git.ts#L25) |
| 19 | `owner_host_stale` | 47 / 1 | `owner_host_stale` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/owner-host-stale.ts#L50) |
| 20 | `access_policy_pending` | 50 / 2 | `access_policy_pending`, `access_policy_widening_held`, `access_policy_invalid`, `access_policy_store_mismatch` | 4 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/folder-access.ts#L127) |
| 21 | `unlabeled_people_folders` | 51 / 1 | `unlabeled_people_folders` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/unlabeled-people-folders.ts#L16) |
| 22 | `open_shared_pages` | 52 / 1 | `open_shared_pages` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/open-shared-pages.ts#L16) |
| 23 | `access_raw_only_rules` | 57 / 2 | `access_raw_only_rules`, `access_audience_members` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/access-lineage.ts#L57) |
| 24 | `access_labelled_only_members` | 58 / 1 | `access_labelled_only_members` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/access-labelled-only.ts#L39) |
| 25 | `access_pages_read_by_nobody` | 59 / 1 | `access_pages_read_by_nobody` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/access-pages-read-by-nobody.ts#L77) |
| 26 | `access_shared_source_unread` | 60 / 2 | `access_shared_source_unread`, `access_disabled_member_credentials` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/access-reach.ts#L110) |
| 27 | `attest_read_shared_scope` | 61 / 1 | `attest_read_shared_scope` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/attest-read-access.ts#L64) |
| 28 | `guest_source` | 62 / 1 | `guest_source` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/guest-source.ts#L108) |
| 29 | `function_search_path` | 65 / 1 | `function_search_path` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/function-search-path.ts#L38) |
| 30 | `guard_ledger_checks` | 66 / 1 | `guard_ledger_checks` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/guard-ledger-checks.ts#L19) |
| 31 | `database_encoding` | 68 / 1 | `database_encoding` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/database-encoding.ts#L11) |
| 32 | `schema_version` | 69 / 1 | `schema_columns`, `schema_missing_tables` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/schema-health.ts#L205) |
| 33 | `schema_function_bodies` | 70 / 1 | `schema_function_bodies` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/schema-function-bodies.ts#L44) |
| 34 | `embedding_column_registry` | 77 / 1 | `embedding_column_registry` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/embedding-health.ts#L296) |
| 35 | `embedding_identity_unqualified` | 79 / 1 | `embedding_identity_unqualified` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/embedding-identity.ts#L34) |
| 36 | `graph_coverage` | 84 / 2 | `graph_coverage` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/graph-health.ts#L23) |
| 37 | `orphan_ratio` | 85 / 2 | `orphan_ratio` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/graph-health.ts#L144) |
| 38 | `stale_mentions` | 86 / 3 | `stale_mentions`, `timeline_orphans`, `slug_collisions` | 3 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/graph-health.ts#L263) |
| 39 | `segmented_tiling` | 87 / 1 | `segmented_tiling` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/graph-health.ts#L336) |
| 40 | `timeline_history` | 88 / 34 | `timeline_history`, `privacy_label_ignored`, `safe_index_pending`, `credential_projection_pending`, `connector_checkpoints`, `persistence_request_indexes`, `persistence_request_growth`, `persistence_write_stall`, `lost_caller_writes`, `connector_held_items`, `git_held_files`, `frontmatter_hook`, `orphan_persistence_bindings`, `foreign_ownership_marker`, `coordination_lock_location`, `unbound_source`, `writer_version`, `stale_embedding_effects`, `google_calendar_readable`, `google_api_access`, `atom_retirements_restorable`, `generation_retirements`, `generation_held`, `generation_pending`, `extractor_facts_expired`, `unwithdrawn_facts`, `conversation_label_facts`, `conversation_outcomes_stale`, `captured_facts_active`, `agent_session_facts`, `facts_redaction_marker`, `loop_facts_drift`, `ontology_facts_fenced`, `stale_frontmatter_keys`, `maintenance_write_drift` | 35 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/graph-health.ts#L294) |
| 41 | `jsonb_integrity` | 91 / 14 | `jsonb_integrity`, `takes_weight_grid`, `child_table_orphans`, `raw_provenance`, `source_config_shape` | 5 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/data-integrity.ts#L92) |
| 42 | `markdown_body_completeness` | 94 / 1 | `markdown_body_completeness` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/data-integrity.ts#L320) |
| 43 | `oversized_pages` | 95 / 2 | `oversized_pages`, `scraper_junk_pages` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/content-quality.ts#L23) |
| 44 | `quarantined_pages` | 96 / 3 | `quarantined_pages`, `flagged_pages`, `unverified_extractions` | 3 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/content-quality.ts#L282) |
| 45 | `facts_extraction_health` | 100 / 1 | `facts_extraction_health` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/knowledge-health.ts#L171) |
| 46 | `effective_date_health` | 101 / 1 | `effective_date_health` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/knowledge-health.ts#L458) |
| 47 | `salience_health` | 102 / 1 | `salience_health` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/knowledge-health.ts#L589) |
| 48 | `queue_health` | 103 / 1 | `facts_health` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/queue-assets.ts#L17) |
| 49 | `global_maintenance_timeouts` | 104 / 1 | `global_maintenance_timeouts` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/global-maintenance-timeouts.ts#L78) |
| 50 | `global_maintenance_stalled` | 105 / 1 | `global_maintenance_stalled` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/global-maintenance-stalled.ts#L21) |
| 51 | `transcript_archive_freshness` | 107 / 3 | `transcript_archive_freshness` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/transcript-archive.ts#L116) |
| 52 | `embed_backfill_stalled` | 108 / 1 | `embed_backfill_stalled` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/embed-backfill-stalled.ts#L71) |
| 53 | `connector_account_mismatch` | 110 / 1 | `connector_account_mismatch` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/connector-account-mismatch.ts#L52) |
| 54 | `grant_new_ops_available` | 113 / 1 | `grant_new_ops_available` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/grant-new-ops.ts#L197) |
| 55 | `image_embedding_coverage` | 117 / 1 | `image_embedding_coverage` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/image-embedding-coverage.ts#L51) |
| 56 | `sync_freshness` | 118 / 5 | `sync_consolidation`, `content_hash_duplicates`, `code_chunk_metadata`, `undeclared_db_only_pages` | 4 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/sync-search.ts#L50) |
| 57 | `unlinked_facts` | 132 / 1 | `unlinked_facts` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/unlinked-facts.ts#L250) |
| 58 | `planner_stats_stale` | 139 / 1 | `planner_stats_stale` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/planner-stats.ts#L40) |
| 59 | `retrieval_feedback_health` | 140 / 1 | `retrieval_feedback_health` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/retrieval-feedback.ts#L14) |
| 60 | `transcript_secret_exposure` | 141 / 1 | `transcript_secret_exposure` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/transcript-secrets.ts#L67) |
| 61 | `revision_backfill` | 142 / 1 | `revision_backfill` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/revision-backfill.ts#L23) |
| 62 | `trust_tiers` | 144 / 1 | `trust_tiers` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/trust-tiers.ts#L24) |
| 63 | `provenance_stamp_drift` | 145 / 1 | `provenance_stamp_drift` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/provenance-stamp-drift.ts#L18) |
| 64 | `trust_scan` | 146 / 3 | `trust_scan` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/trust-scan.ts#L25) |
| 65 | `trust_sources_unclaimed` | 147 / 1 | `trust_sources_unclaimed` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/trust-sources-unclaimed.ts#L25) |
| 66 | `trust_release_unpreviewed_fields` | 148 / 1 | `trust_release_unpreviewed_fields` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/trust-release-unpreviewed.ts#L18) |
| 67 | `write_gate_holds_stranded` | 150 / 1 | `write_gate_holds_stranded` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/write-gate-holds-stranded.ts#L248) |
| 68 | `core_memory` | 151 / 1 | `core_memory` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/core-memory.ts#L112) |
| 69 | `two_consumers_on_host` | 153 / 3 | `two_consumers_on_host`, `consumers_without_heartbeat`, `host_identity_mismatch` | 3 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/persistence-consumers.ts#L145) |
| 70 | `runtime_build_skew` | 155 / 1 | `runtime_build_skew` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/runtime-build-skew.ts#L147) |
| 71 | `extract_atoms_held_failed` | 157 / 1 | `extract_atoms_held_failed` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/atom-holds.ts#L17) |
| 72 | `model_batches_stuck` | 158 / 1 | `model_batches_stuck` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/model-batches.ts#L13) |
| 73 | `extraction_input_truncated` | 159 / 2 | `conversation_detection_ambiguous`, `extraction_input_truncated` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/extraction-input.ts#L64) |
| 74 | `derivation_unpriced_model` | 160 / 1 | `derivation_unpriced_model` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/derivation-pricing.ts#L18) |
| 75 | `ghost_pages` | 161 / 1 | `ghost_pages` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/ghost-pages.ts#L30) |
| 76 | `origin_twins` | 162 / 1 | `origin_twins` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/origin-twins.ts#L15) |
| 77 | `slug_path_mismatch` | 163 / 1 | `slug_path_mismatch` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/slug-path-mismatch.ts#L58) |
| 78 | `rename_identity_downgrades` | 164 / 1 | `rename_identity_downgrades` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/rename-identity-downgrades.ts#L18) |
| 79 | `legacy_slug_spellings` | 165 / 1 | `legacy_slug_spellings` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/legacy-slug-spellings.ts#L21) |
| 80 | `purge_parked_pages` | 166 / 1 | `purge_parked_pages` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/purge-parks.ts#L39) |
| 81 | `derived_origin_parked` | 167 / 1 | `derived_origin_parked` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/purge-parks.ts#L79) |
| 82 | `purge_mirror` | 168 / 1 | `purge_mirror` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/purge-mirror.ts#L62) |
| 83 | `derivation_purge_sweeps` | 169 / 1 | `derivation_purge_sweeps` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/derivation-purge-sweeps.ts#L17) |
| 84 | `missing_recorded_files` | 170 / 1 | `missing_recorded_files` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/missing-recorded-files.ts#L20) |
| 85 | `sync_overwritten_db_edits` | 172 / 1 | `sync_overwritten_db_edits` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/overwritten-edits.ts#L18) |
| 86 | `sync_rows_behind_checkpoint` | 173 / 1 | `sync_rows_behind_checkpoint` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/rows-behind.ts#L29) |
| 87 | `person_title_duplicates` | 176 / 1 | `person_title_duplicates` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/entity-duplicates.ts#L45) |
| 88 | `entity_duplicates` | 177 / 1 | `entity_duplicates` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/entity-duplicates.ts#L130) |
| 89 | `dedupe_auto_links` | 178 / 1 | `dedupe_auto_links` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/entity-duplicates.ts#L223) |
| 90 | `outside_content_fences` | 180 / 1 | `outside_content_fences` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/outside-content-fences.ts#L23) |
| 91 | `mcp_request_log_retention` | 182 / 1 | `mcp_request_log_retention` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/mcp-request-log.ts#L91) |
| 92 | `storage_manifest` | 183 / 1 | `storage_manifest` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/storage-manifest.ts#L58) |
| 93 | `facts_undated_lines` | 184 / 1 | `facts_undated_lines` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/facts-pages.ts#L52) |
| 94 | `secret_store` | 185 / 3 | `secret_store` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/secret-store.ts#L119) |
| 95 | `owner_identity` | 186 / 1 | `owner_identity` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/owner-identity.ts#L119) |
| 96 | `fence_integrity` | 187 / 1 | `fence_integrity` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/fence-integrity.ts#L253) |
| 97 | `search_mode` | 188 / 1 | `synopsis_tier_coverage`, `hidden_by_search_policy` | 2 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/sync-search.ts#L138) |
| 98 | `orphaned_private_queue` | 190 / 1 | `orphaned_private_queue` | 1 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/sync-search.ts#L200) |
| 99 | `graph_signals_coverage` | 192 / 7 | `junk_entity_hubs`, `brainstorm_health`, `source_routing_health`, `oauth_confidential_client_health`, `oauth_client_scope_health`, `entity_link_coverage`, `timeline_coverage` | 7 | [Unchanged run](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/sync-search.ts#L243) |

### The two warnings outside99 (pre-existing, not out-of-scope edits)

| Check / entry | Baseline line | Proxy refusals | Exact warning | Cause / source |
|---|---:|---:|---|---|
| `rls` |63 |0 |Could not check RLS status |PGLite has an explicit applicable-engine skip; Rust enters the non-PGLite branch and `db.getConnection()` throws because it has no Postgres singleton. Existing catch emits `checkError`. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/schema-health.ts#L119) |
| `rls_event_trigger` |72 |0 |Could not check RLS event trigger |Same direct singleton path, independent of engine method proxy; PGLite explicitly skips unsupported triggers. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/schema-health.ts#L340) |

`db.getConnection()` throws ‘No database connection’ if the singleton is absent ([source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/core/db.ts#L536)); Rust construction opens its native store rather than Postgres ([source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/core/engine-construct.ts#L21)). Both warning rows and their source are unchanged from accepted base. They were excluded from the99 predicate specifically because it requires `refusals>0`; that predicate counts engine-proxy events, not every direct-SQL error.

## Shared-file ownership and no-out-of-scope route audit

| Changed file | Approved owner / route | Exact diagnostic warning destinations | Boundary verified |
|---|---|---|---|
| `src/commands/doctor/checks/data-integrity.ts` | `cross_modal_modality_backfill`; b | `cross_modal_modality_backfill`, `unified_multimodal_coverage` | Only runCrossModal changed. runJsonbIntegrity and runMarkdownBody (other99) are byte-identical; runIntegrity/runWhoknows also unchanged. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/data-integrity.ts#L179) |
| `src/commands/doctor/checks/git-writer.ts` | `checkout_lagging`; approved(a) discovery only | **None added after owner backout** | Earlier5d22070b had an unapproved all-four warning fallback. Owner removed import+catch delta; final committed a406a0de file exactly equals14e042b (SHA-256 below). Source discovery still uses shared served sourceRoots; a typed read failure now propagates with identical error identity, not four warnings. |
| `src/commands/doctor/checks/queue-assets.ts` | `image_assets`; b | `image_assets`, `ocr_health` | Only runImageAssets changed. Other99 runQueueHealth (including facts_health) and index-audit functions/declarations byte-identical. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/queue-assets.ts#L190) |
| `src/commands/doctor/checks/memory-writeback.ts` | `memorable_relay_health`; b | `memory_writeback` | Doctor-local observer and result replacement only. memorable_relay_health file-plane result stays independent. Original engine passed to config resolver preserves LKG WeakMap identity. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/checks/memory-writeback.ts#L329) |
| `src/commands/doctor/skill-checks.ts` | `skill_conformance`; b | `skill_preconditions` | Only skillPreconditionsCheck changed. File-only conformance/brain-first/manifest/currency checks retain their own results. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/commands/doctor/skill-checks.ts#L244) |
| `src/core/facts/writeback-config.ts` | `memorable_relay_health`; doctor_opt_in_support_for_b | `memory_writeback` | Optional onReadError observer only; try/catch prevents hook from changing fallback. All existing config/default/gate behavior retained without hook. Only production opt-ins are the two memory-writeback.ts calls; no global catch/rethrow or audience/upkeep policy change. [Source](https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/src/core/facts/writeback-config.ts#L212) |

### Remaining warning routes: no defensive(a) fallback remains

- At historical5d22070b both(a) entries had unapproved capability-warning masks. Both are backed out in final committed a406a0de. Remaining `doctorCapabilityWarning`/`observeDoctorCapabilities` routes belong to the15(b) entries; **neither(a) entry imports that helper or converts a served-read refusal into a diagnostic warning**. The helper recognizes typed code (including operator envelope), not engine kind or message text; no registry-wide handler was added. Registry, category, priority, score and exit-policy source files remain unchanged through final a406a0de.
- `git_convergence.ts` sourceRoots is shared only by `git_convergence`/`tracked_ownership_marker`, `checkout_lagging`, and `foreign_writers`, all approved. Its original SQL literal stays on SQL engines; Rust uses existing `readDoctorSources("roots_live_ordered")`. Supporting typed refusal is promoted only within those local doctor helpers.
- **Owner backout verified:** `git-writer.ts` now uses original `const found = await checkouts(ctx)` with no capability warning import or catch. The earlier055 report proposed the four-warning fallback, but proposal text was not approval. All four checkout names preserve original throw behavior. The new final-head fresh output has no checkout rows; verified counts remain unchanged. This audit read the completed rerun, rather than executing it.
- **Rules backout verified:** `rules-regression.ts` has no capability-warning import/catch. Typed `sourceRecordsRawConfig` discovery is preserved for lacksRawSql engines; SQL engines keep listSources. The Rust-only omission of unsupported `omitBodies` is preserved; SQL listPages keeps `omitBodies:true`. Any discovery refusal propagates the original error object. Normal rule-regression warnings for actual failed standing rules remain unchanged; they are findings, not new refusal masks.
- The source-only continuity check finds exactly `runCrossModal` changed in data-integrity.ts and exactly `runImageAssets` changed in queue-assets.ts. Thus preserved `jsonb_integrity`, `markdown_body_completeness`, and `queue_health` remain byte-identical despite sharing edited files.96 other preserved entry files are entirely unchanged.
- `writeback-config.ts` observer is optional, observation cannot throw out of its guarded callback, and the only production opt-ins are two `buildMemoryWritebackCheck` calls. Config LKG remains keyed by the original engine. Shared audience/client-usage/upkeep modules and their non-doctor defaults are unchanged.
- Existing known-finding enrichment in legacy authority, unscoped token exposure, and wakeshift still targets those same approved check names. It introduces no new entry or dynamic warning destination outside the declared emits.

## Owner’s git-writer backout: history and final committed verification

- Initial verification saw owner-owned uncommitted backouts at historical5d22070b. Reverified final committed `a406a0de4698899103a2c807de9a94d63c86dcac`:git-writer exactly equals accepted base; rules mask remains absent with served reads/omitBodies fix intact. This audit made no commit.
- `git diff --quiet 14e042b -- src/commands/doctor/checks/git-writer.ts` returned0. Current file and accepted-base file SHA-256 both equal `bd0f5f154cd31df0724f65832e295225cc42c90f81128d4597f929268f2f0cb3`; pinned-head version hash was `ec35a1e7ddf918db7af57498b0289a0e350c04d8edb380e1b0d6dcc7ebb5a215`.
- Inspected the strict regression: `served checkout refusal propagates unchanged without new warning routes`, asserting `.rejects.toBe(refusal)` against `gitWriterEntry.run`. That rejects warning substitution and proves error-object identity.
- Read owner-generated saved logs, did not execute the tests: `/var/tmp/c1/057/git-mask-red.log` records0 pass/1 fail for PGLite,PG17:55432,PG16:55433; `git-mask-green.log` records1/0 in each; `git-mask-revert-red.log` records0/1 in each. The owner reports restored green after the revert. I verified the restored current source equals accepted base; I did **not** locate a separate saved restored-three-arm log for this exact test and do not claim to have verified that final matrix. `owned-route-green.log` is unrelated to this assertion (false-ok/crasher routes) and is not used as checkout proof.
- Data-integrity’s enabled `unified_multimodal_coverage` and queue-assets’ independent `ocr_health` fallbacks remain within their approved registry entries, as the owner confirmed. Neither appears as an extra warning in the saved fresh census; their genuine disabled/successful results stay ok.

## Owner’s rules(a) backout: history and final committed verification

- Inspected the owner diff: removed only the new `doctorCapabilityWarning` import and source-discovery try/catch. Preserved the typed served `sourceRecordsRawConfig` projection and `ownerOnlyPages` option split (Rust omits `omitBodies`, SQL keeps it). Neither `git-writer.ts` nor `rules-regression.ts` now contains `doctorCapabilityWarning`.
- Current rules source SHA-256: `81ee4b1859ed1c9d06e4d55b193b20cb2f7c8e01615659561e2cad6fea136d04`. Unlike git-writer, it is intentionally not byte-identical to accepted base:the two approved served-path changes remain.
- Read the strict test `served rule source refusal propagates unchanged without a new warning mask`:it makes `listSourceRecords` throw a specific capability error and asserts `runRulesRegressionDoctor(...).rejects.toBe(refusal)`.
- Read owner-generated logs, did not rerun tests:`rules-mask-red.log` has0 pass/1 fail in PGLite,PG17:55432,PG16:55433; `rules-mask-green.log` has1/0 in each; `rules-mask-revert-red.log` has0/1 in each. Current production source is restored without the mask. This audit does not invent a separate restored-three-arm rerun result.
- Five unapproved warning destinations existed at historical5d22070b (four checkout,one rules); **zero remain at final committed a406a0de**. The new unique-nonexistent-home final-head capture independently confirms189=17+170+2; the result is no longer provisional.

## Hypotheses evaluated

| Hypothesis | Result | Evidence |
|---|---|---|
| There are exactly two literal Rust-only checks. |Discarded |Three Rust-only minus one PGLite-only; complete sets above. |
| All189 warnings are the old99 warnings/entries. |Discarded |99 entries produce170 warnings;17 approved new warnings and2 old direct-SQL warnings complete189. |
| The extra two RLS warnings were introduced by this change. |Discarded |Already warn at inventory lines63/72; source file byte-identical; zero proxy events explain exclusion from99. |
| Inventory provenance16960 invalidates using it at accepted14e042. |Discarded for99 |Every99 entry module identical across those pins; sole changed production helper is unrelated soak reader. |
| Sharing edited modules silently changed preserved entries. |Discarded in audited diff |All99 run functions/declarations identical; only cross-modal and image-asset functions changed in the two shared modules.170 warning semantic rows match exactly. |
| The(a) entries add unauthorized refusal-warning routes. |**Accepted at pinned head; corrected by both owner backouts** |Five destinations:four checkout and one rules. Both imports/catches removed; typed served reads remain, original error identity restored. This supersedes the initial approval interpretation. |
| Current saved Rust ordinary exit1 proves warning policy changed. |Discarded |One existing minions_migration fail remains; warning-only nonzero behavior was not introduced. |
| Fresh capture proves a new clean exact-final-head run. |**Accepted for new057 capture only** |Unique nonexistent homes asserted by runner; completed summary records a406a0de; init success, final raw engines/counts verified. Historical056 capture remains invalid as fresh-home proof. |

Final5d22070b→a406a0de production delta is restricted to the two(a) mask backouts and the approved `unscoped_multi_user_token` static-literal rewrite. Fresh unknown message/details/checkname remain exact in the new capture. All99 preserved entry bodies/declarations are byte-identical through final head; no continuity claim relies on the earlier head alone.

## Verification and machine-readable evidence

- Exact group lists, all189 check rows, all15+99+2 entry mappings, four set-difference branches, source URLs/lines, input hashes, and per-entry source continuity are in `/var/tmp/c1/057/warning-groups.json`.
- Source audit used static TypeScript parsing and pinned `git show`/diff plus completed final-head raw JSON. Rechecked all99 source functions/declarations through a406a0de and all189 warning names/status groups from new raw. This audit ran no suite/typecheck/CLI; it independently verified the main’s completed fresh runtime evidence.
- gstack closest helper profile check: `gstack: ok 1.111.0.0 for=review-voice (pins: skipped (helper runtime))`. Installed gstack has no `investigate` skill (instruction mismatch recorded); no gstack workflow run is claimed.

### Final input SHA-256

- `/var/tmp/c1/057/final-fresh-cd5anyh8/raw/rust-doctor.stdout`: `12650eba2f2508b28dc039583e9a37e671b0290aab7a851634371e4a9975f363`
- `/var/tmp/c1/057/final-fresh-cd5anyh8/raw/pglite-doctor.stdout`: `b0ea1a3ed372fab655010ade9c1de7140d07965710977b49a56a44e683b402dd`
- `/var/tmp/c1/054/raw/rust-sync-inventory.entries.jsonl`: `70f5bf3e8fc8008d67122ef24e8e5114afb0dae1b29e51b6483bd8ff9d2765ba`

Fresh summary:`/var/tmp/c1/057/final-truly-fresh-summary.log`; unique scratch parent:`/var/tmp/c1/057/final-fresh-cd5anyh8`.

0 VMs left

https://github.com/garrytan/gbrain/blob/a406a0de4698899103a2c807de9a94d63c86dcac/rust/README.md#L314
