# Part 8 owned JSON paths: reserved RawValue key (EMBER-p8-rawvalue-r2-ckpt-1)

Branch `vorflux/part8-rawvalue-paths`, parent `633e8c4f0e`:
1. `2b5914b724` red tests (test-only).
2. `1fcc971993` take-proposals Rust tally 6 -> 7 compared (test-only; the red run used `-t` and missed it).
3. `7368df4892` fix: 5 product files, all through the shared `jsonb/plain.rs`.
4. `719e8d859c` coverage.tsv regenerated (`coverage.ts --write`), test metadata only.

| Path | Decoder | Test | 633 | 61c | fix | fix reverted |
|---|---|---|---|---|---|---|
| jobs status (JobRecord data, submission_authority, result, progress, stacktrace, quiet_hours, spend_authorization) | `jsonb::de_*` -> `plain::de_value/de_opt_value` | 7 native `jobs::status::tests::part8_status_preserves_reserved_*` | red | red | green | red |
| `persistence.rs` all_requests -> head_blocker (RequestRecord intent, authority, outcome, extra/recovery) | `plain::de_value/de_opt_value`, extra `plain::de_record_map` | 4 native `head_blocker::tests::part8_head_blockers_reserved_*` | red | red | green | red |
| `op_checkpoint.rs:269` list -> git-gap census (HousekeepingRow.completed_keys) | `plain::de_value` | native `part8_checkpoint_reserved_records_list_and_feed_git_gap` + parity part8-83-served | red | red | green | red |
| `op_checkpoint.rs:813` document read | `plain::de_value` | native `part8_checkpoint_reserved_document_round_trips` + parity take-proposals | red | red | green | red |
| `eval_harness_catalog.rs:597` text rows | `plain::from_slice` | native `part8_catalog_reserved_frontmatter_stays_a_jsonb_column` + parity eval-harness-reads | red | red | green | red |

Native `part8_`: 633 0/14, 61c 0/14, fix 14/0, fix reverted 0/14.
Parity (eval-harness-reads, part8-83-served, take-proposals): fix reverted (p8-routing.node = 633 Rust) 52 pass / 4 fail (3 reserved cases + the tally pin); fix 63/0 with part8-84-served and jobs-health added.
Full gbrain-store lib 1810 passed, 0 failed, 5 ignored. Integration `jobs` 15/0, `jobs_status` 15/0. tsc 0, check:regen-all 0, PCE alone 20/0.
clippy (no -D warnings): one warning, collapsible_if at jobs.rs:1981, from 65a20c5ea4 in the part8 base; not in this diff.

Gaps (not owned or no open key slot): link_temporal.rs:904 and link_queries.rs:513 hold scalar records only. jsonb_param (persistence.rs:398) decodes with serde_json and changes a reserved key on redactWriteRequestRow and stampLaneHeadClaim; master code, not changed by part 8; first item of the sweep. (Corrected: this line said "persistence.rs:401 is `refuses:persistence_journal`". Observed on redactWriteRequestRow: the Rust arm refuses the key with `invalid_argument`, see `../mf2red/STATUS.md`.) op_checkpoint.rs:685 and :785 are native-only endpoints. InboxRecord.payload is not owned.
Jobs and requests are native-only tests: no all-arm typed writer, and the N-API binding (`serde_json::from_value`) can change the key before storage.
