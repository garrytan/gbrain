# Reserved-key audit of gbrain-store JSON decoders (at af30876132)

Method: all 41 non-plain `deserialize_with` sites listed; Part 8 chains traced by reading code (TS member -> napi family -> Store method -> decoder). About 800 raw serde_json decode sites exist in non-test code; only those on the traced chains were classified. Rows marked "not traced" were not followed. No tests were run for this audit.

Classes: fixed (plain decoder, owned by part 8), covered (pinned by a test), named (reached by part 8, not fixed), not reached.

| file:line | decoder | record / field | Part 8 reach | class |
|---|---|---|---|---|
| persistence/effects.rs:44, 56, 58, 61 | `plain::de_value` / `de_opt_value` | EffectRecord data, outcome, recovery, claim_owner | readHeadBlockerRows (head_blocker.rs:186 -> all_effects effects.rs:211); countGitGap* (git_gap_census.rs:269) | fixed by af30876132; covered by the 4 native + 2 parity cases |
| persistence.rs:416 + journal.rs:216, 218, 222, 239 | plain | RequestRecord (all_requests) | readHeadBlockerRows (head_blocker.rs:182), readRecoveringHeadRow | fixed; covered by head_blocker.rs:395-410 `part8_head_blockers_reserved_intent/authority/outcome/recovery` |
| jobs.rs:844-853 + fields jobs.rs:391-440 | plain fields | JobRecord | countJobsByStatus (jobs/status.rs:141), readSourceJobCounts (jobs/status.rs:423) | fixed; covered by jobs/status.rs:557-569 `part8_status_preserves_reserved_*` |
| persistence/op_checkpoint.rs:269, 685, 785, 813 | plain field (housekeeping.rs:92) | HousekeepingRow.completed_keys | owned path; reader chain not traced | fixed |
| eval_harness_catalog.rs:597 | `plain::from_slice` | eval catalog record | eval-harness reads | fixed |
| eval_harness_catalog.rs:591, 733 | none needed | DerivedAliasValue, PageHead (no Value field) | eval-harness reads | safe by type |
| persistence/worktree_admission.rs:43-59, read at :76-80 | generic (no deserialize_with) | RefreshRecord.outcome and flattened `extra` (`Map<String, Value>`) | readHeadBlockerRows (head_blocker.rs:187 all_refreshes -> worktree_facts :116); one bad record fails the whole scan | named; no test. Rust writers exist: refresh_store.rs:535 (refresh_write_in) and worktree_admission.rs:158 (complete_synced_refresh_in); neither is reached by a part 8 member |
| pages.rs:192 | `jsonb::de_opt_value` | PageRecord.write_origin (top-level Value) | readSourcesNotReadable (cli_reads/sources.rs ~495-531 -> any_visible_page :95) | named, highest severity: a top-level reserved key fails the page scan |
| cli_reads/sources.rs ~187-193 (re-parsed generically at jsonb_exact.rs:417-424) | generic | PageOrigin.frontmatter (nested) | listSourcePathPages (sources.rs:300 -> scan_live_origins :200) | named |
| sources.rs:37 | generic (`Exact<Map>`) | SourceRecord.config (nested) | listLocalPathSources, listSourceRecords (countUnreadableFilesAt, readFirstSourceId, listOwnedContentRows), readPlainSyncSource, readGitGapSourceRow(s) | named |
| persistence.rs:398-405 `jsonb_param` | generic `from_str::<Value>` | phase JSON on stampWriteClaim, renewWriteClaim, stampLaneHeadClaim, redactWriteRequestRow | none of these members is in a p8 coverage group | not reached by part 8; master code; first item of the sweep (see `../mf2red/STATUS.md`) |

Not traced to part 8: code_edges/traversal_cache.rs:57; contradictions.rs:55, 57, 85; dream.rs:31, 38, 40; jobs.rs:558 (InboxRecord.payload); jobs/subagent.rs:107, 144; journal.rs:808 (WriterRecord.grant_ceiling); page_extraction_state.rs:57; pages.rs:499 (VersionRecord.write_origin); pages.rs:2462 (VersionPreimage.frontmatter, `de_map`); persistence/topology.rs:34, 39; stats.rs:54; telemetry.rs:232; trust/belief_events.rs:116, 121; trust/row_trust.rs:30; trust/write_gate.rs:166, 168.
Numeric or non-JSON (no reserved-key risk): identity_auto.rs:38, 47, 49; links.rs:140, 142; page_embedding_budget.rs:114, 116; pages.rs:312; snapshot.rs:99-138.

Named items reached by part 8 (for the PR body), most severe first: PageRecord.write_origin (pages.rs:192); RefreshRecord outcome/extra (worktree_admission.rs:43-59); SourceRecord.config (sources.rs:37); PageOrigin.frontmatter (cli_reads/sources.rs ~192). The version, seed, inline-write and number-text paths are in `../final-red/STATUS.md`.
