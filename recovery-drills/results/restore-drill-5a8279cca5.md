Rust restore drill: as_expected

commit 5a8279cca53c7f74b27fff70020f59e4f58a3491, addon sha256 18ccbbab4f793229, 2026-12-13T20:43:25.999Z

checks 151: pass 125, refused 17, not_served 9, fail 0, unexpected 0

| stage | check | state | expected | detail |
|---|---|---|---|---|
| init | init_keeps_rust_config | pass | pass | exit 0, {"status":"success","engine":"rust","path":"/var/tmp/rd-run5/work/main/.gbrain/brain.rust","mode":"existing","config_unchanged":true} |
| init | init_rust_flag | not_served | not_served | gbrain init --rust: exit 2, {"status":"error","reason":"invalid_flag","message":"unknown flag --rust for 'gbrain init'","error":"unknown_flag","code":"unknown_flag","suggestion":"Did you m... |
| write | putPage | pass | pass | served |
| write | addTag | pass | pass | served |
| write | addLink | pass | pass | served |
| write | addTimelineEntry | pass | pass | served |
| write | setConfig | pass | pass | served |
| write | putRawData | pass | pass | served |
| write | insertFact | pass | pass | served |
| write | createVersion | pass | pass | served |
| write | sealChunks | pass | pass | served |
| backup | create | pass | pass | exit 0, blockers [], store {"engine_format_version":25,"generation":15,"brain_id":"bb61bdce-5a23-40f9-b0be-5285c0b9a2df","schema_version":350,"snapshot_manifest_sha256":"47938349214b9c0b5... |
| backup | create_changes_nothing_readable | pass | pass | [] |
| write_after | putPage_new | pass | pass | served |
| write_after | sealChunks_new | pass | pass | served |
| write_after | putPage_edit | pass | pass | served |
| write_after | addTag | pass | pass | served |
| write_after | setConfig | pass | pass | served |
| write_after | deletePage | pass | pass | served |
| restore | restore_new_brain | pass | pass | exit 0, {"ok":true,"root":"/var/tmp/rd-run5/work/restored-1","quarantined_jobs":0,"reconnect_required":["Runtime packages and Bun; reinstall with gbrain-setup.","Known ... |
| restore | brain_id_rotated | pass | pass | archived bb61bdce-5a23-40f9-b0be-5285c0b9a2df, restored 4ca731c5-6bb2-41b6-9232-589b601e15c4 |
| compare | diff config autopilot.dream.enabled | pass | pass | expected: the restore turns automation settings off; backup "true" -> restored "false" |
| compare | diff sources | pass | pass | expected: a source outside the managed folders is detached by the restore; backup [{"id":"default","local_path":null,"archived":null},{"id":"ext","local_path":"/var/tmp/rd-run5/work/elsewhere","archived":null}] -> restored [{"id":"default","local_path":null,"archived":null},{"id":"ext","local_path":null,"archived":null}] |
| compare | restored_equals_backup_time | pass | pass | 2 differing keys, 0 unexpected; 30 keys compared |
| compare | write_after_backup_absent | pass | pass | gamma null, alpha body "Alpha body about a zebra crossing." |
| compare | search_compared_non_empty | pass | pass | keyword hits at backup time ["notes/alpha"], restored ["notes/alpha"] |
| compare | reads_not_served | pass | pass | every compared read is served |
| compare | reads_without_errors | pass | pass | no read errors |
| compare | original_untouched_by_restore | pass | pass | records.redb bytes unchanged by the restore command; readable diff [] |
| compare | archive_untouched_by_restore | pass | pass | sha256 87e4865f76003517 |
| compare | verify_store_restored | pass | pass | verdict ok |
| compare | restore_changed_only_owned_records | pass | pass | moved tags 43,4d,53 |
| cli_read | get | not_served | not_served | exit 1, "member=executeRaw capability=raw_sql outcome=none written=nothing" |
| cli_read | search | not_served | not_served | exit 1, "member=readPageTrustRows capability=pages outcome=none written=nothing" |
| cli_read | stats | pass | pass | exit 0, "{" |
| cli_read | list | not_served | not_served | exit 1, "member=listPages (option listColumnsOnly) capability=pages outcome=none written=nothing" |
| rerun | same_target_refused | refused | refused | exit 1, restore_target_exists |
| rerun | second_target_restores | pass | pass | exit 0 |
| rerun | second_restore_equals_first | pass | pass | [] |
| rerun | second_restore_new_brain_id | pass | pass | 4ca731c5-6bb2-41b6-9232-589b601e15c4 vs dc9d995d-f643-45eb-9a34-2e5ece6dd440 |
| refuse_guest_source_tag_0 | putPage | pass | pass | served |
| refuse_guest_source_tag_0 | addTag | pass | pass | served |
| refuse_guest_source_tag_0 | addLink | pass | pass | served |
| refuse_guest_source_tag_0 | addTimelineEntry | pass | pass | served |
| refuse_guest_source_tag_0 | setConfig | pass | pass | served |
| refuse_guest_source_tag_0 | putRawData | pass | pass | served |
| refuse_guest_source_tag_0 | insertFact | pass | pass | served |
| refuse_guest_source_tag_0 | createVersion | pass | pass | served |
| refuse_guest_source_tag_0 | sealChunks | pass | pass | served |
| refuse_guest_source_tag_0 | seed_record | pass | pass | a guest source (tag 0x30) |
| refuse_guest_source_tag_0 | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: unclassified_state (1, tag 0x30). See docs/guides/troubleshooting.md#restore-step-unsupported."] |
| refuse_guest_source_tag_0 | restore_refuses_by_name | refused | refused | exit 1, unclassified_state: "reason=unclassified_state count=1 kinds=tag 0x30 store_format=25 generation=17 gbrain=0.60.847.0 addon_build=1fa60b419c84cfcc44d8ba3b7844234f0572d2bb6fb8497cd1... |
| refuse_guest_source_tag_0 | nothing_published | pass | pass | published false; original and archive unchanged |
| refuse_secret_store_tag_3 | putPage | pass | pass | served |
| refuse_secret_store_tag_3 | addTag | pass | pass | served |
| refuse_secret_store_tag_3 | addLink | pass | pass | served |
| refuse_secret_store_tag_3 | addTimelineEntry | pass | pass | served |
| refuse_secret_store_tag_3 | setConfig | pass | pass | served |
| refuse_secret_store_tag_3 | putRawData | pass | pass | served |
| refuse_secret_store_tag_3 | insertFact | pass | pass | served |
| refuse_secret_store_tag_3 | createVersion | pass | pass | served |
| refuse_secret_store_tag_3 | sealChunks | pass | pass | served |
| refuse_secret_store_tag_3 | seed_record | pass | pass | a secret store entry (tag 0x33) |
| refuse_secret_store_tag_3 | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: unclassified_state (1, tag 0x33). See docs/guides/troubleshooting.md#restore-step-unsupported."] |
| refuse_secret_store_tag_3 | restore_refuses_by_name | refused | refused | exit 1, unclassified_state: "reason=unclassified_state count=1 kinds=tag 0x33 store_format=25 generation=16 gbrain=0.60.847.0 addon_build=1fa60b419c84cfcc44d8ba3b7844234f0572d2bb6fb8497cd1... |
| refuse_secret_store_tag_3 | nothing_published | pass | pass | published false; original and archive unchanged |
| refuse_page_extraction_state_e | putPage | pass | pass | served |
| refuse_page_extraction_state_e | addTag | pass | pass | served |
| refuse_page_extraction_state_e | addLink | pass | pass | served |
| refuse_page_extraction_state_e | addTimelineEntry | pass | pass | served |
| refuse_page_extraction_state_e | setConfig | pass | pass | served |
| refuse_page_extraction_state_e | putRawData | pass | pass | served |
| refuse_page_extraction_state_e | insertFact | pass | pass | served |
| refuse_page_extraction_state_e | createVersion | pass | pass | served |
| refuse_page_extraction_state_e | sealChunks | pass | pass | served |
| refuse_page_extraction_state_e | seed_record | pass | pass | page extraction state (~e) |
| refuse_page_extraction_state_e | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: unclassified_state (1, tag 0x7e). See docs/guides/troubleshooting.md#restore-step-unsupported."] |
| refuse_page_extraction_state_e | restore_refuses_by_name | refused | refused | exit 1, unclassified_state: "reason=unclassified_state count=1 kinds=tag 0x7e store_format=25 generation=16 gbrain=0.60.847.0 addon_build=1fa60b419c84cfcc44d8ba3b7844234f0572d2bb6fb8497cd1... |
| refuse_page_extraction_state_e | nothing_published | pass | pass | published false; original and archive unchanged |
| refuse_guest_mark_g | putPage | pass | pass | served |
| refuse_guest_mark_g | addTag | pass | pass | served |
| refuse_guest_mark_g | addLink | pass | pass | served |
| refuse_guest_mark_g | addTimelineEntry | pass | pass | served |
| refuse_guest_mark_g | setConfig | pass | pass | served |
| refuse_guest_mark_g | putRawData | pass | pass | served |
| refuse_guest_mark_g | insertFact | pass | pass | served |
| refuse_guest_mark_g | createVersion | pass | pass | served |
| refuse_guest_mark_g | sealChunks | pass | pass | served |
| refuse_guest_mark_g | seed_record | pass | pass | a guest mark (~g) |
| refuse_guest_mark_g | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: unclassified_state (1, tag 0x7e). See docs/guides/troubleshooting.md#restore-step-unsupported."] |
| refuse_guest_mark_g | restore_refuses_by_name | refused | refused | exit 1, unclassified_state: "reason=unclassified_state count=1 kinds=tag 0x7e store_format=25 generation=16 gbrain=0.60.847.0 addon_build=1fa60b419c84cfcc44d8ba3b7844234f0572d2bb6fb8497cd1... |
| refuse_guest_mark_g | nothing_published | pass | pass | published false; original and archive unchanged |
| refuse_guest_promotion_p | putPage | pass | pass | served |
| refuse_guest_promotion_p | addTag | pass | pass | served |
| refuse_guest_promotion_p | addLink | pass | pass | served |
| refuse_guest_promotion_p | addTimelineEntry | pass | pass | served |
| refuse_guest_promotion_p | setConfig | pass | pass | served |
| refuse_guest_promotion_p | putRawData | pass | pass | served |
| refuse_guest_promotion_p | insertFact | pass | pass | served |
| refuse_guest_promotion_p | createVersion | pass | pass | served |
| refuse_guest_promotion_p | sealChunks | pass | pass | served |
| refuse_guest_promotion_p | seed_record | pass | pass | a guest promotion link (~p) |
| refuse_guest_promotion_p | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: unclassified_state (1, tag 0x7e). See docs/guides/troubleshooting.md#restore-step-unsupported."] |
| refuse_guest_promotion_p | restore_refuses_by_name | refused | refused | exit 1, unclassified_state: "reason=unclassified_state count=1 kinds=tag 0x7e store_format=25 generation=16 gbrain=0.60.847.0 addon_build=1fa60b419c84cfcc44d8ba3b7844234f0572d2bb6fb8497cd1... |
| refuse_guest_promotion_p | nothing_published | pass | pass | published false; original and archive unchanged |
| refuse_access_token_jobs_2b | putPage | pass | pass | served |
| refuse_access_token_jobs_2b | addTag | pass | pass | served |
| refuse_access_token_jobs_2b | addLink | pass | pass | served |
| refuse_access_token_jobs_2b | addTimelineEntry | pass | pass | served |
| refuse_access_token_jobs_2b | setConfig | pass | pass | served |
| refuse_access_token_jobs_2b | putRawData | pass | pass | served |
| refuse_access_token_jobs_2b | insertFact | pass | pass | served |
| refuse_access_token_jobs_2b | createVersion | pass | pass | served |
| refuse_access_token_jobs_2b | sealChunks | pass | pass | served |
| refuse_access_token_jobs_2b | seed_record | pass | pass | an access token (jobs 0x2b) |
| refuse_access_token_jobs_2b | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: unclassified_state (1, access tokens (jobs 0x2b)). See docs/guides/troubleshooting.md#restore-step-unsupport... |
| refuse_access_token_jobs_2b | restore_refuses_by_name | refused | refused | exit 1, unclassified_state: "reason=unclassified_state count=1 kinds=access tokens (jobs 0x2b) store_format=25 generation=16 gbrain=0.60.847.0 addon_build=1fa60b419c84cfcc44d8ba3b7844234f0... |
| refuse_access_token_jobs_2b | nothing_published | pass | pass | published false; original and archive unchanged |
| refuse_oauth_client_and_local_writer | putPage | pass | pass | served |
| refuse_oauth_client_and_local_writer | addTag | pass | pass | served |
| refuse_oauth_client_and_local_writer | addLink | pass | pass | served |
| refuse_oauth_client_and_local_writer | addTimelineEntry | pass | pass | served |
| refuse_oauth_client_and_local_writer | setConfig | pass | pass | served |
| refuse_oauth_client_and_local_writer | putRawData | pass | pass | served |
| refuse_oauth_client_and_local_writer | insertFact | pass | pass | served |
| refuse_oauth_client_and_local_writer | createVersion | pass | pass | served |
| refuse_oauth_client_and_local_writer | sealChunks | pass | pass | served |
| refuse_oauth_client_and_local_writer | seed_record | pass | pass | an OAuth client and a local writer |
| refuse_oauth_client_and_local_writer | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: archived_authority (2, local writers 0b0b0b0b-0000-4000-8000-000000000001; OAuth clients c1). See docs/guide... |
| refuse_oauth_client_and_local_writer | restore_refuses_by_name | refused | refused | exit 1, archived_authority: "reason=archived_authority count=2 kinds=local writers 0b0b0b0b-0000-4000-8000-000000000001; OAuth clients c1 store_format=25 generation=17 gbrain=0.60.847.0 ad... |
| refuse_oauth_client_and_local_writer | nothing_published | pass | pass | published false; original and archive unchanged |
| cli_write | putPage | pass | pass | served |
| cli_write | addTag | pass | pass | served |
| cli_write | addLink | pass | pass | served |
| cli_write | addTimelineEntry | pass | pass | served |
| cli_write | setConfig | pass | pass | served |
| cli_write | putRawData | pass | pass | served |
| cli_write | insertFact | pass | pass | served |
| cli_write | createVersion | pass | pass | served |
| cli_write | sealChunks | pass | pass | served |
| cli_write | cli_put | not_served | not_served | exit 1, "member=executeRaw capability=raw_sql outcome=none written=nothing" |
| cli_write | cli_import | not_served | not_served | exit 1, "member=replaceDerivedAliases capability=pages outcome=none written=nothing" |
| cli_write | backup_names_blocker | refused | refused | exit 0, blockers ["This archive would not restore on this build yet: archived_authority (1, local writers d802dde2-d063-4d7b-8644-da4bff573ac9). See docs/guides/troubleshooting.... |
| cli_write | restore_refuses_by_name | refused | refused | exit 1, archived_authority: "reason=archived_authority count=1 kinds=local writers d802dde2-d063-4d7b-8644-da4bff573ac9 store_format=25 generation=19 gbrain=0.60.847.0 addon_build=1fa60b41... |
| cli_write | nothing_published | pass | pass | published false; original and archive unchanged |
| cli_write | cli_local_writer_revoke | not_served | not_served | exit 1, "member=executeRaw capability=raw_sql outcome=none written=nothing" |
| cli_write | cli_local_writer_list | not_served | not_served | exit 1, "member=executeRaw capability=raw_sql outcome=none written=nothing" |
| cli_write | identity_revokeLocalWriter | not_served | not_served | engine_capability_missing: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran. |
| cli_write | engine_revokeLocalWriterRow | pass | pass | served |
| cli_write | backup_after_typed_revoke_clears_blocker | pass | pass | revoke results [true]; blockers after revoke [] |
| cli_write | restore_after_revoke | pass | pass | exit 0, undefined |
