# 1c-fix progress (RULING EMBER-mu-1c-neon-fix), worktree /var/tmp/wt-mu15
- Unit B paused: vorflux/mu-unitB = 9461f3a3c7 (N3-5 done, pushed). N3-6 test WIP saved: /var/tmp/mu15/n3-6-tests-wip.patch
  (red confirmed: D8 test fails pglite/postgres/rust on sql/embedded/served arms; segmented test in append-concurrency not yet run).
  N3-6 fix design: regionTail(engine,snapshot,region,hidden|null); preparer passes writer-authority predicate
  (storedWriterSubjectReadings(engine,row.authority,row.source_id), hidden if ANY reading hides) only when remote&&expectedTail;
  segmentedRegionTail gets the same guard over joined tail texts; regionHoldsHiddenCitation fail-closed on error.
- Local branch vorflux/mu-slug-exact checked out at f1c7ce9be9 in wt-mu15. Neon report: /var/tmp/mu15/neon-report.md
- N2: tests appended to rust/crates/gbrain-store/src/seed/tests.rs (4 tests), test_support mu_logged_store_with_retention,
  stub log_meta_proves_fresh in seed.rs (returns true). Next: run red, then real fix in claim():
  own = writer_id.is_empty() && own_open.is_some_and(|o| host==o.host_id); meta_key -> read_meta + log_meta_proves_fresh.
- CARBON ruling (EMBER-mu-1c-carbon-fix) received; full report session eebd7d7c-4f37-468f-b74f-4b87d9635da1. Adds:
  CARBON-1 read members never consult the claim; claim only for closed allowlist of WRITE members, exact options slot (putPage args[2] plain record), inside MemberClaim+write grant; unlisted fail closed; oracle test (same reply exists/not in ungranted source) on served env+config.
  CARBON-3 get_tags, get_tags_query, get_versions match slug verbatim unconditionally all arms; parity test + sensitivity filter (entities/evidence/people.ts:295) test.
  CARBON-4 link_queries::publish verbatim (exact_slug only where SQL normalizes).
  CARBON-5 own = writer_id empty && write_ids empty && fence None && ops non-empty && own_open.is_some_and(host). Tests: writer_id, empty ops, fence, foreign host, trimmed. Legit fresh store refused -> DECISION, don't loosen.
  CARBON-6 test: tx(withStoredSlug lockPageKeys Notes/Cap, then unscoped putPage) writes notes/cap on all arms; fails with 8d96642879 pages.rs fallback. get_tags/get_versions asserts in slug-normalize.test.ts.
  CARBON-7=N3 currentRevision; CARBON-8=N6+N7 (replayHash includes stored_slug where honored; remove emission where unread).
  cargo fmt --check drift relevance_mentions.rs, chronicle_events.rs: if present on 39bb3153b0 leave it, say so.
  READY: head, finding->SHA map N1-N7 + CARBON-1..8, revert-red per finding, N7 choice per path, tallies, size vs 39bb3153b0.
- N2 + CARBON-5 DONE: commit 5744e7486f (local mu-slug-exact, on f1c7ce9be9). seed.rs: own_open_time_write() predicate (writer_id empty && write_ids empty && ops non-empty && own_open.is_some_and(host) && ops ⊆ open_time); log_meta_proves_fresh (trimmed_through None && lineage empty; None meta = fresh) checked after scan.
  Tests (seed/tests.rs): a_member_write_to_an_open_time_key_refuses_the_seed, a_store_without_an_open_origin_refuses_an_empty_writer_log_record, a_store_whose_log_trimmed_a_real_write_refuses_the_seed, only_an_untrimmed_single_timeline_log_meta_proves_fresh, only_an_own_host_writerless_open_time_record_is_own_upkeep (control + named writer, no ops, write ids, foreign host, no open origin, non-open-time key).
  red (stub): 4 FAILED / 368 pass. green: 373/0. revert-red (old predicate + meta=true): 5 FAILED / 368. clippy -D warnings rc=0.
  Fence: CommitMeta::fence is "Not written to the record" (commit_log.rs ~127) -> no record carries a fence; cannot test; named in predicate doc. Raise in READY.
  Note: injecting a raw log record into a mu_logged_store is not possible as a control: the injecting write itself logs a record on a log key. Hence predicate unit test.
- cargo fmt --check drift: 5 files (facts/relevance_mentions.rs, generations/chronicle_events.rs, link_queries/link_temporal.rs, persistence/writer_status.rs, trust/belief_purge_ledger.rs); none changed in 39bb3153b0..HEAD => trunk drift, left alone.
