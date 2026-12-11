# HANDOFF: multi-user Rust lane, round 13 (TAG EMBER-mu-r13)

Never merge this branch. Living file: updated after each step.

## Branches
| Branch | SHA | Rule |
|---|---|---|
| `rust-engine/multiuser` | 39bb3153b0 | Do not push. |
| `vorflux/multiuser-trunk7-backup` | 5cafa46b5b | Never move. |
| `vorflux/mu-slug-exact` | see log below | ff only. |
| `vorflux/mu-unitB` | ea86d8eef1 | Unit B done, READY sent (ff only). |

## Env
Worktree /var/tmp/wt-mu17, CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu17, CARGO_PROFILE_DEV_DEBUG=line-tables-only.
`arms.sh <tag> <file> [pglite pg embedded served config]` (5 arms; pg = GBRAIN_TEST_BACKEND=postgres). Logs /var/tmp/mu17/.
Postgres: `sudo -n pg_ctlcluster 17 main start; sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"`.

## Step log
1. sealChunks (ruling 1): KEPT with a test. 775b153c73 adds parity case "sealChunks by a capital spelling ...".
   Red (sealChunks exact read reverted): embedded/served/config 20/1 each, PageRevisionConflictError (twin's revision).
   Green: pglite 21/0, pg 21/0, embedded/served/config 21/0. Addon md5 (41efed9b23 code, this machine) a875b62451589fa8354dd7250d652381.
2. N5 + CARBON-6: DONE, 95cfb6e5e2 (tests only; the fix itself landed in 41efed9b23, which removed the held-key fallback).
   Green: cargo stored_slug_writes 9/0; slug-normalize pglite/pg/embedded/served/config 22/0; served claim test 6/0.
   Red (8d96642879 fallback restored in Store::put_page, addon md5 a5eaea490a33dd228e85595131b81a83): cargo 8/1
   (a_held_capital_page_key_is_not_a_stored_slug_scope_for_a_put); parity embedded 21/1 (lock case).
   NOT red: parity served/config and claim 'locked existing/new key'. Reason: the owner drops the lockPageKeys frame's
   stored_slug claim (args[0] is an array, so storedSlugClaimHolds is false), the lock holds the lowercase key, and the
   fallback never fires. Re-run this revert-red after N1 adds lockPageKeys to the claim allowlist.
3. CARBON-3 + N3 + CARBON-7: DONE.
   - N3/CARBON-3 049d02fe4c: get_tags, get_tags_query, get_versions match the slug verbatim; exactSlug removed from
     TagsQuery/VersionsOptions and the TS gating. Tests: cargo tag_and_version_reads_match_the_slug_as_sent_with_no_scope
     (+ tags() helper now unscoped), parity "getTags and getVersions by a capital spelling ..." and "the Exa company clue
     reads the sensitivity tags ...". Green 24/0 x5 (addon-n3 md5 8243592668ce687762b295fb1e7e2401). Red: old store code
     cargo 8/2; parity with addon-41ef 22/2 on embedded/served/config (the Exa case sends the family-tagged company).
   - N3/CARBON-7 a8f8cc3b9a: putPage catch reads currentRevision at exactSlug ? slug : normalizeSlug(slug), exactSlug read.
     Parity "a rejected revision check ..." green 25/0 x5; red (old pages.ts) 24/1 on the 3 Rust arms.
4. N1 + CARBON-1: DONE, bdb3fac28f. New served/stored-slug-claim.ts: closed list putPage/upsertChunks/sealChunks
   (options args[2], plain record) + lockPageKeys (every key of the claimed slug, plain record, string source); a member
   claim limits the check to claim.sourceId before any read; the read runs under withRemoteCaller + withMemberClaim +
   access. Reads and unlisted members never probe.
   Tests: test/served-stored-slug-claim-check.test.ts (unit, fake engine) 4/0; served claim test (env + config routes)
   adds hostile args[1] and oracle-gone (remote team-only claim, getTags/getVersions/putPage, same reply for
   Notes/Cap vs Notes/Absent, zero readPageSnapshot calls) -> 10/0. slug-normalize served/config 25/0. typecheck 0.
   rust-owner-ipc-remote 16/0.
   Red: old session-calls.ts -> served claim 6/4 (hostile + oracle on both routes; old probe read default with no claim).
   Old logic in the new module -> unit 0/4.
   N5 re-run with addon-fallback: served claim 8/2 ('locked existing key' on both routes); parity served/config lock case
   fails (plus the 2 N3 cases, since that addon predates N3). N5 now red on every arm.
   check:module-size: 5 FAILs, all trunk files untouched by the lane (page-prepare.ts, serve-http.ts, hybrid.ts,
   error-registry.ts, ops/facts.ts); identical at 39bb3153b0.
   036d992adb: remote-admit-dispatchers pins ruled for the new module (REACH, withRemoteCaller, prepareCall txn branch) -> 35/0.
5. N6 + N7 + CARBON-8: DONE.
   - N6/CARBON-8 275674bf42: session-calls.ts sets fake.storedSlug only when the claim held. Served claim test case
     "a callback carries the stored-slug scope back ..." (owner putPage patched to call a PageInput probe, cbcall back to
     the client reads currentStoredSlug) green 12/0; red (old spread) 10/2 ('no page'/'deleted' got the scope).
     remote-admit pin adds the 'claimed' branch -> 35/0.
   - N7 served 1971c614d7 (choice: refuse): served/session.ts refuses a non-txn frame with stored_slug
     (engine_capability_missing); served/client.ts sends stored_slug only for kind 'call' + storedSlugApplies (new export).
     Test "outside a transaction, a write under a stored-slug scope is refused and a read sends no scope" green 14/0;
     red: server refusal removed 12/2 (put 'ran'); client filter removed 12/2 (getTags refused).
   - N7 owner socket c3321a267e (choice: refuse): owner-ipc/client.ts refuses kind 'call' + storedSlugApplies before
     sending, and drops the stored_slug field (server never read it; 'fn' re-derives scope in writeByStoredSpelling).
     rust-owner-ipc-frames 22/0; red: refusal off 21/1 (put sent); old client 21/1 (put sent, stored_slug on frames).
   - Regression: slug-normalize served/config 25/0; repair-slug-spelling, stored-slug-spellings, slug-spelling-repair-reads,
     legacy-slug-spellings-doctor, page-delete-slug-stores served/config all green.
   - rust-owner-ipc-audience-takeover.serial 7/1 ('a remote whole operation handed over ...', member_mismatch): TRUNK
     failure, not the lane: fails on 39bb3153b0 TS + an addon built from 39bb3153b0 (md5 5d4c1781b004ed43656f6395ec085ac7).
6. Gates (head c3321a267e, addon md5 8243592668ce687762b295fb1e7e2401; Rust unchanged since 049d02fe4c):
   cargo stored_slug_writes 10/0; gbrain-store --lib 1966/0 (6 ignored); clippy -D warnings 0; fmt drift only the 5 trunk
   files. slug-normalize 25/0 x5; served claim 14/0; unit claim 4/0; remote-admit 35/0; owner-ipc-remote 16/0;
   owner-ipc-frames 22/0; typecheck 0; check:regen-all fresh (25). Size vs 39bb3153b0: 32 files +1615/-204;
   non-test (r12 filter: src + gbrain-store/src + changelog.d, minus seed/tests.rs, test_support.rs) 20 files +319/-113.
   Tally: full rust-tally.ts --write (PG arm, final addon) passed every parity file except two, so it wrote nothing:
   coverage.test.ts (coverage.tsv stale from the lane's new cases -> regenerated by coverage.ts --write, 685e3dcac5) and
   collate-persistence-b (trunk stop pin lane-2.tsv executeRaw@page-prepare.ts due 2026-12-10, now past; lane untouched).
   slug-normalize rows from the tool's row output (GBRAIN_TEST_PARITY_TALLY_OUT) plain and managed: 16 equal / 9 stopped
   (was 9/9) -> 52cfac9222. Final size: 32 files +1629/-218; non-test 20 files +319/-113. READY sent at head 52cfac9222.
7. Unit B merge/resume: not started.

## Resume
1. cd /var/tmp/wt-mu17 (detached at the mu-slug-exact head); rebuild addon with `bun run rust:build` if Rust changed.
2. Continue at step 7 (Unit B merge/resume); commit one finding per commit; `git push origin HEAD:vorflux/mu-slug-exact` (ff).

## HOLD (2026-12-11 01:52 UTC, Ember)
- Ember checked 52cfac9222. Both Gemini reviewers now review f1c7ce9be9..52cfac9222.
- Do NOT push rust-engine/multiuser or vorflux/multiuser-trunk7-backup. Do NOT start the Unit B merge until both PASS. Do not move the collate-persistence-b pin date. No new code while waiting.
- Before the hold arrived, I made a LOCAL-ONLY trial merge: 69b6867eec = origin/vorflux/mu-unitB (9461f3a3c7) + plain merge of 52cfac9222. It merged clean; typecheck 0; check:regen-all fresh; hidden-edit-boundaries 5/0 on pglite, pg, embedded, served, config.
- It is NOT pushed and has no branch. The worktree /var/tmp/wt-mu17 is parked at 52cfac9222, clean. After both PASS, redo the merge (or reuse 69b6867eec if still present), then apply n3-6-tests-wip.patch and resume step 7.
- Remotes verified: multiuser 39bb3153b0, backup 5cafa46b5b, mu-slug-exact 52cfac9222, mu-unitB 9461f3a3c7.

## PASS + step 7 start (2026-12-11 ~02:25-03:00 UTC)
- EMBER-mu-r13-PASS: both Gemini reviewers PASS at 52cfac9222. Pushed plain ff: rust-engine/multiuser 39bb3153b0 -> 52cfac9222; vorflux/multiuser-trunk7-backup 5cafa46b5b -> 52cfac9222.
- Merge: vorflux/mu-unitB 9461f3a3c7 -> b4bebcff9e (--no-ff merge of 52cfac9222; same tree as trial 69b6867eec). typecheck 0, regen-all fresh, hidden-edit-boundaries 5/0 x5 arms, slug-normalize 25/0 x5, served claim 14/0, owner-ipc-frames 22/0, remote-admit 35/0, unit claim 4/0.
- NOTE fixes on mu-unitB, pushed ff b4bebcff9e -> 9866616d25:
  - 16467c89c5 carbon D1 (empty sourceId; snapshot.page.source_id === sourceId). unit claim red 4/1, green 5/0, revert 4/1; served claim 14/0 served+config.
  - 6c81c1675e carbon D2/neon D1 chunks.ts exact-or-normalizeSlug + exactSlug:true; new slug-normalize case (capital NFD stored + lowercase NFD legacy + NFC normal). red: Rust 3 arms 25/1 ("legacy row"); green 26/0 x5; revert 25/1 x3 Rust arms.
  - ee110f1383 test-only: isRemoteCaller recorded. Code already correct; red shown by mutant (withRemoteCaller removed) 4/1; green 5/0.
  - 672b156bb6 carbon D3 storedSlugApplies false for normal form. red: unit 5/1, owner-ipc-frames 22/1; green 6/0, 23/0 (frames byte-equal but id); revert same red.
  - c89b5aa515 coverage.tsv (coverage.ts --write); 9866616d25 tallies slug-normalize 17/9 plain+managed (tool row output).
- neon D2 (master-preserved 3/866) deferred to the master-merge step. Pin date untouched. No master PR.
- NEXT: apply n3-6-tests-wip.patch on mu-unitB, then C3-5=A items (see earlier sections). Worktree /var/tmp/wt-mu17 detached at 9866616d25, clean.

## Unit B resume (EMBER-mu-r13-NOTES-OK, 2026-12-11 ~03:35-03:50 UTC)
- 4a2708bb68 N3-6 a+b (C3-7): page-append.ts. Preparation judges the tail's hidden citations by the stored writer
  (storedWriterSubjectReadings, any reading hides => hidden); request-time catch path uses remoteTargetHidden only when
  ctx.remote !== false; segmentedRegionTail now guards hidden citations (digest withheld). Tests: D8 owner positive
  control (readable_by now names member + owner) + segmented CITED test (remote get_page body:none is refused
  hidden_source_blocks, so the test asserts the digest is absent from that reply).
  Green: append-concurrency 11/22/22/22/22 (pglite/pg/emb/served/config... pg 11), extract-timeline 20/38/56/56/56, all 0 fail.
  Red/revert: both tests fail on all 5 arms without the fix (D8 is servedArmStop on served/config Rust arms; N3-9 fixes that).
  Pushed ff 9866616d25 -> 4a2708bb68.
- Gates: typecheck 0, engine-dynamic-import ok. check:function-size has 3 trunk FAILs in untouched files
  (coordinator.ts publishMutation 310, served/client.ts connectServed 312, served/session-calls.ts sessionCalls 305).
- NEXT: C3-5=A shared resolver at src/core/search/hidden-citation-chunks.ts (search->page-window edge already exists).
  Plan: remote only (ctx.remote===false returns early); per call cache per page_id; inline: readPageSnapshot +
  readPageDocument(hideHeld) + hidden block byte ranges (sourceBlocks offsets); span-first (spanHoldsChunk) else
  unique text match else drop; drop when a hidden range is only partly inside the chunk (header elsewhere);
  segmented page with any hidden block => drop its chunks. Wire into chunks.ts, get-page-body aroundChunk, evidence.ts.

## C3-5 = A (2026-12-11 ~04:30 UTC)
- b6f71b9129 red tests (test/engine-parity/hidden-citation-chunks.test.ts 3 cases; append-concurrency segmented C3-5 case;
  tally rows, postgres-unit-arms row, coverage.tsv) + 8-line stub of src/core/search/hidden-citation-chunks.ts.
- 1782148e6b fix: shared resolver withoutHiddenCitationChunks (span first via spanHoldsChunk, else unique text >=16 bytes,
  else drop; segmented page with any hidden block drops all its chunks; ctx.remote===false returns first; one
  getChunkWindows batch per call, cached per params object). Wired into get_chunks, aroundChunk, withoutHiddenCitationHits
  (search, query, queryFillPage, recall, assemble_evidence). New hiddenBlockRanges in timeline-source-blocks.ts.
  Source +142 (resolver 115), tests +179.
- Red (stub): 1p/2f on pglite/pg/embedded/served/config; segmented 1p/1f pglite+pg. Green: 3/0 on 5 arms; segmented
  2 pass; full append-concurrency 12/0 pglite+pg. Revert-red (3 wiring files at b6f71b9129): 1p/2f on 5 arms, 1p/1f seg.
- Regression (pglite/pg/embedded): chunks 21, page-window-chunk-reads 2, private-page-reads 25, rechunk-chunk-ids 2,
  held-fence-cells 5, trust-tier-reads 30, hidden-edit-boundaries 5, link-reads 16; known-as-of-hidden-citation 1,
  extract-timeline-member-privacy 20/38 (pglite/pg), all 0 fail. rust-parity-tally 8/8.
- Perf, 1K pages citing a hidden page, member keyword search, pglite: base median 160.3/149 ms, fix 157/160.2 ms (noise).
- Known gap: served arms skip around_chunk_id and assemble_evidence for remote callers (readWindowChunk and
  resolveFrozenHits are not remote reads there; pre-existing L3 gap).
- Over-drop classes: mixed chunk (hidden tail + public text); every chunk of a segmented page with any hidden block;
  unlocatable chunk on a page with hidden blocks; transformed evidence text on such a page.
- Master-port follow-up: port the resolver to master (not started).
- NEXT: N3-4 as a new engine member matchTextsToWebsearch(texts, query) (SQL: to_tsvector(lang, gbrain_fts_input(t)) @@
  websearch_to_tsquery(lang, q); Rust: to_tsvector_in + websearch_to_tsquery + ts_matches; wire like wordLexemes).

## N3-4 (2026-12-11 ~04:50 UTC): DONE, pushed
- d52160fe28 red (test/engine-parity/hidden-citation-keyword-match.test.ts), b4e93bedaa fix. mu-unitB = b4e93bedaa.
- Fix: new read-only engine member `matchTextsToWebsearch(texts, query)` (engine-sql/websearch-match.ts via sqlFragment + linkRead; Rust keyword/websearch_match.rs, english only, napi keyword family; store member refuses non-english like other keyword members). search/evidence.ts `withoutHiddenCitationHits` drops `queryLexemes`; batches every keyword_hit row whose visible text changed into ONE call on `${visible}\n${title}`; query = collapseWebsearchDashRuns(parseQueryOperatorsSafe(raw).compiledWebsearchQuery). CJK raw query: substring rule per cjkMatchGroups alternative. Empty query: no gate.
- Registered: member-access, members/content (keyword_search), typed-member-classes, OWNER_IPC_REMOTE_TYPED_READS, write-map, remote-trust-floor NO_MEMORY_TEXT, remote-read-guard-sweep TEXT_ONLY_READS, coverage.ts FAMILIES search, engine-surface-coverage list, postgres-engine-sql-cases OOS.search, goldens (runtime/types/rls/sql-text classification), rust/docs/store/keyword.md, adapter digests, status.md. Tally rows 2/0 (second case = member parity case).
- Red d52160fe28: 0p/1f x5 arms (pglite arm fails first, Rust arm never reached). Green b4e93bedaa: 2p/0f x5. Revert-red (evidence.ts at d52160fe28): 1p/1f x5 (member case passes; behaviour case member:false).
- The red commit's case declared methods ['putPage','searchKeyword']; the case never calls searchKeyword (hidden in red by the earlier failing expect). The fix commit declares ['putPage','searchKeywordPages','matchTextsToWebsearch'].
- Cargo: websearch_match 1/0; clippy -p gbrain-store -p gbrain-napi --all-targets -D warnings rc=0; rustfmt check 0. Addon md5 e98ec3950739bac9d9fc2cc5f1a22a15 (pre-N3-4 copy /var/tmp/mu17/addon-pre-n34.node).
- Regressions 0 fail: hidden-citation-chunks 3 x5; keyword-visibility 7, link-reads 16, fts-german 4, served-remote-keyword-search 1 (pglite/pg/embedded); extract-timeline-member-privacy 20/38, known-as-of-hidden-citation 1/1 (pglite/pg).
- Gates: typecheck 0, regen-all fresh, engine-dynamic-import ok, engine-sql-dynamic ok, ratchet ok, brands ok, census ok; module-size/function-size only the known 5+3 FAILs. remote-read-guard-sweep 27/0, owner-ipc-remote 16/0, confirming-reads 10/0, sql-text 15/0, coverage 6/0, parity-tally 8/0.
- PRE-EXISTING on base 4a2708bb68 too (not N3-4): export-surface-golden types (listChronicleCoverageGapRows, listDerivedStreamSlugs, fence/rank namespace drift; only my lines added), engine-surface-coverage `disconnectDeadline` unclassified (10/1), engine-sql-caller-raw-sql-pins 730/4 (readChronicleBackfillBatch x3, listExpiringOriginPages).
- Not regenerated: internal/docs/research/served-remote-proof-inventory.tsv (needs a traced served gate run).
- Source ~ +114/-29 (TS +53/-29 tracked + 20 new; Rust 41 new incl. its unit test). Remaining over-drop: an OR-fallback keyword hit still needs the full websearch match on the visible text.
- NEXT: N3-7 a-d, N3-9 test part, C3-4/6/8/9, closure naming, READY.

## N3-7 (2026-12-11 ~05:10 UTC): DONE, pushed
- e1075d07e0 red (test/large-pages/segmented-hidden-citation.test.ts, 121 test lines), 98779d1ae2 fix (+37/-20 source, 6 files). mu-unitB = 98779d1ae2.
- (b) per-segment hidden-citation scans miss a bullet a forced cut splits (`- **20` | `25-06-18** | ...`): get_page lines/grep/fetch, tailDigest, hidden-citation-chunks pageView. Fix: read-range.ts `segmentedRegionTexts` joins each region's rows; all three scan whole regions. tailDigest now withholds if any hidden block is anywhere in the tail's region (over-withhold, O(region) = old remote cost).
- (c) body:'none' refused before mode handled (pages.ts:209, readPartialBody): now skipped for 'none'; tailDigest withholds.
- (a) editionView checked the LIVE generation with an undefined pin -> revision_changed swallowed to edition_pruned. Now opens the edition's own generation; permission_denied propagates (assertSegmentedBodyPermitted outside the catch).
- Red 0p/4f pglite+pg; green 4p/0f pglite+pg; revert-red 0p/4f pglite+pg. Rust arms N/A (openAppendBrain is pglite/postgres only). assemble_evidence row held in red (guard).
- Test amend before push: as_of clean `why` matches the trusted local verdict (history_unknown), not a guessed null; stricter, not looser.
- Regressions 0 fail: append-concurrency 12, edit-segmented 17, segmented-get-page-parity 6, valid-time-gbra217 24, known-as-of-hidden-citation 1, segmented-get-cross-cut-withdrawal 4, get-page-slices 24 (pglite+pg); hidden-citation-chunks 3/0 x5.
- PRE-EXISTING (not this work): segmented-evidence "a segment read that fails ... segment_read_failed" fails 4p/1f identically at f1c7ce9be9, b4bebcff9e, 4a2708bb68, 1782148e6b, e1075d07e0 (block undefined: remote hidden-citation filter drops fail-closed when readSegmentTexts throws).
- Gates: same known modsize/fnsize/surface/pins failures only; typecheck/regen/dynimp/ratchet/sqldyn/brands/census 0.
- Next: N3-9 test part.

## N3-9 test, C3-8, C3-6 image (2026-12-11 ~05:30 UTC): DONE, pushed. mu-unitB = 643fd99345
- N3-9 test part abffbc4819 (test-only): dead served branch + `.toContain(true)` OR removed; one strict per-row expect {ok:true, code:''} on 5 rows; served arm stays pinned by D12 test. Green 20/38/56/56/56 x5 arms. Mutation check: as_of row on HIDDEN -> fails naming get_page:as_of page_not_found. (Member get_chunks on hidden page answers [] ok, no leak.)
- C3-8 ec9f046ec9 red / 55c83dba04 fix (+14/-2 page-edit.ts): applyPageSectionEdit no longer counts hidden citation pieces as protected; keepHiddenBlocks re-inserts the replaced span's hidden blocks after the new body. Red 5p/1f x5, green 6p/0f x5, revert-red 5p/1f x5. Fence control still refuses protected_fence_in_section. Regressions edit-page 23, remote-privacy-sweep 440, edit-segmented 17 (pglite+pg) 0 fail.
- C3-6 image 46adb8069d red / 643fd99345 fix (1 line search.ts): query image branch runs withoutHiddenCitationHits. test/query-image-hidden-citation.serial.test.ts (PGLite only, gateway mock). Red 0/1, green 1/0 (+query-image-flag 3/0), revert-red 0/1.
- C3-6 (b)(c-stems) closed by N3-4. C3-6 (a) count oracle: DECISION sent (A withhold for restricted remote callers / B exact count by reading+filtering up to cap / C adjust by shown drops, residual named).
- Next: C3-4 (search_exact, safeSynopsis x4, proactive-brief), C3-9, closure naming.

## C3-6 (a) ruling A (2026-12-11 ~05:45 UTC): DONE, pushed. mu-unitB = d3ecf4cbeb
- ac9cf3d776 red / d3ecf4cbeb fix (+48/-15 src: keyword-paging.ts, search.ts, keyword-count-text.ts, lean-meta.ts).
- Predicate keywordCountWithheld(ctx) = remote && access.restrictions_present (brain + caller only). Withheld: keyword_total line (hybrid search, query), match:keyword `total` (now null + total_withheld:true, line "Keyword match count not shown to this caller"), retrieved_count = rows returned. match:keyword rows for such callers are read past hidden-dropped rows (readVisibleRows, cap 10,000 rows read) so truncated/shown_to/next count visible rows only; an explicit offset skips visible rows.
- Test test/engine-parity/hidden-citation-keyword-count.test.ts (3 parity cases): member hidden vs absent byte-identical over search keyword / search / query / `<w> OR common` at limit 2; local control and no-members/no-readers remote control keep exact counts (guards).
- Red 2p/1f x5, green 3p/0f x5, revert-red 2p/1f x5. Regressions 0 fail: keyword-match 2 x5, search-keyword-paging 30, cli-keyword-count 18, lean-meta 10, query-operators 25, remote-privacy-sweep 440, image 1 (pglite+pg), e2e keyword-paging-parity 15.
- Named loss: members and owners on brains with members or readers lists lose the keyword count line on remote search. Named residual: a remote caller on a brain with no members and no readers lists still gets a count that includes words only a bullet citing a private page holds (kept byte-identical by ruling). Over-cap residual: >10,000 dropped rows in a row ends the listing early.

## CORRECTION: segment_read_failed is a Unit B regression, not pre-existing
- Clean re-runs (PGLite, separate worktree): 5/0 at f1c7ce9be9, b4bebcff9e, 4a2708bb68, trunk 52cfac9222, master b102b1934d. First failing commit 1782148e6b (C3-5 fix). The earlier "fails at f1c7ce9be9" bisect was wrong.
- Cause: withoutHiddenCitationChunks drops every chunk of a segmented page when its segment read throws (fail closed), so assemble_evidence returns no block. DECISION sent.

## SRF ruling A (05:42 UTC): STOPPED at the tiling precondition, DECISION sent
Probe (PGLite, 1.45 MB page: 4 truth segments + 1 timeline segment, 471 chunk rows):
- Truth chunks overlap (up to ~400 bytes; 280 overlaps) and skip 1-byte separators (167 gaps, max 1 byte). 56 chunk_texts are 1 byte shorter than their span.
- No stored projection length: the last truth chunk ends past static_proj_bytes (278163 > 266923), so a segment's end cannot be checked.
- A truth segment whose projection is empty (static_proj_bytes 0, 415 KB raw) has no chunks. 20 fenced_code chunks carry no span.
- The timeline segment ends exactly at static_proj_bytes. chunk_index is contiguous 0..470 over all sources.

## SRF ruling A2 (2026-12-11 ~06:10 UTC): DONE, pushed. mu-unitB = 8112dc532f
- be88ffbfe7 red: test/engine-parity/hidden-citation-segment-fallback.test.ts, cases (a)-(f) on a hand-built segmented page, read forced to fail. Red 5p/1f (a) on pglite, pg, embedded, served, config.
- 8112dc532f fix: new src/core/search/hidden-citation-fallback.ts (segmentFallbackDrops) + pageView wiring. Green 6/0 on 5 arms. Revert-red 5p/1f (a) on 5 arms.
- Mutation checks (pglite): removing each check turns exactly its case red: crossing lines (d), gap (b), index hole (c), empty segment (f), chunk texts (e). row_limited cap (50,000 rows) has no case.
- segmented-evidence 5/0 on pglite and pg (the regression is closed). hidden-citation-chunks 3/0, keyword-count 3/0, keyword-match 2/0 on 5 arms; remote-privacy-sweep 440/0 pglite+pg.
- Residual (named): on the error path only, a missing final chunk of a segment cannot be seen. Over-drop: a page whose chunk_index has gaps after a replace (segmented chunk_index is an insertion sequence) drops on the error path.

## SECOND Unit B regression found: segmented-evidence-read-cost (DECISION sent)
- test/large-pages/segmented-evidence-read-cost.test.ts: 1/0 at trunk 52cfac9222, b4bebcff9e and 1782148e6b~1; 0/1 at 1782148e6b and every later commit. Loaded 42,769,375 bytes, bound 2,094,210.
- Cause: C3-5 pageView reads every segment text of a segmented page for a remote reader (hiddenSourceSlugs over the whole body).
- test/large-pages/read-cost.test.ts 0/4 is NOT Unit B: red at trunk 52cfac9222 and f1c7ce9be9, green on master b102b1934d. Lane follow-up.

## C3-6a residual vs master: master counts the same way
- master b102b1934d, pglite, same remote caller (no member, brain with no members and no readers lists): "Keyword matches: 1 page" for the hidden-only word, and master shows the bullet text itself to this caller. Parity item: named residual with a follow-up.

## COST ruling A + read-cost fix (2026-12-11 ~06:55 UTC): DONE, pushed. mu-unitB = e0ae736195
- 953a2168e3 red (tests), e0ae736195 fix. The red commit alone may not typecheck: its tests name the new member.
- New engine member readAnyPageHiddenFromCaller(sourceId, {policy}): `SELECT 1 FROM pages WHERE source_id=$1 AND NOT <policy> LIMIT 1` (same predicate as readPageHiddenFromCaller; live and soft-deleted rows count). PGLite, Postgres, Rust store + napi + StoreMember, owner IPC remote read, served arg scope (source outside the grant answers true). Interface member in engine-members/read-statements.ts (engine.ts net zero).
- Gate: remoteSourceHidesAnyOnce(ctx-or-call, engine, sourceId), memoized once per request and source; any error answers true (fail closed, current path). Used in hidden-citation-chunks pageView (segmented branch), get-page-body assertSegmentedReadsPermitted, assertSegmentedBodyPermitted and the tailDigest hiddenIn.
- Per-source exactness: hiddenBlocks resolves each citation with resolveSlugWithAlias(block.source, sourceId) and tests it with remoteTargetHidden(engine,true,sourceId,slug), which only calls readPageHiddenFromCaller(sourceId, slug); a missing slug is not hidden. assertNoHiddenSourceBlocks uses the same pair in the same sourceId. A citation can only resolve inside the hit's own source, so "no page of this source is hidden" proves no citation is hidden.
- Green: hidden-citation-segment-fallback 11/0, page-visibility 9/0, hidden-citation-chunks 3/0, keyword-count 3/0, keyword-match 2/0 on 5 arms. pglite+pg: segmented-hidden-citation 5/0, read-cost 4/0, segmented-evidence-read-cost 1/0 (bound unchanged), segmented-evidence 5/0, remote-privacy-sweep 440/0, page-visibility-sql-pin 23/0. cargo page_visibility 15/0, access_flag 10/0.
- Revert-red (hidden-citation-chunks.ts + get-page-body.ts restored from 8112dc532f): fallback 6p/5f on 5 arms ((g) segment_read true; (h)-(k) declaredButNotCalled), read-cost 0/4 pglite+pg, segmented-evidence-read-cost 0/1 pglite+pg, read-cost bisect case 0/1 pglite+pg. Member revert-red: pglite only (parity 0/1 before the member existed) plus the new cargo test.
- Named residual (follow-up): when the caller has any hidden page in the source, segmented evidence, get_chunks and get_page still read the page whole.
- Slip, now fixed: the SRF commits be88ffbfe7/8112dc532f shipped a TS2769 typecheck error in hidden-citation-segment-fallback.test.ts (kept/dropped). Fixed in 953a2168e3 by typing them Record<string, boolean>.
- Untraced row: served-remote-proof-inventory.tsv row for readAnyPageHiddenFromCaller was hand-inserted (unproven, basis none, owner L3b), from the static run, not traced.
- rust-census.json not regenerated (runtime census product, not gated; check:derived-census passes).
- Follow-up: hidden-citation-segment-fallback and page-visibility.test.ts are not in rust-served-set.tsv.
- Tallies: hidden-citation-segment-fallback 6 -> 11, page-visibility.test.ts 8 -> 9.

## read-cost.test.ts bisect: fixed in the lane by the COST commit
- First bad first-parent commit 5e59cae35f (merge of Unit A); inside Unit A the first bad commit is f659d6534b ("Citations of unreadable pages stay hidden on every remaining surface"): assertSegmentedReadsPermitted read every segment text for every remote caller, plus the tailDigest hiddenIn check.
- N3-7 (98779d1ae2) skipped the assert for body 'none' but made tailDigest scan the whole region, so body 'none' stayed red.
- Fix: the same cheap-read gate. read-cost 4/0 pglite+pg. Logs /var/tmp/mu17/bisect/.

## C3-6a follow-up
- Accepted as a named parity residual: master counts the same way (see above). KEYWORD_COUNT_CAP is 10,000.

## C3-4 done; next was access-labelled-only and COST-2 (see below).

## C3-4 (2026-12-11 ~07:20 UTC): DONE. 40ff3c75d6 red, bf0efa47a1 fix
- Red: new test/engine-parity/hidden-citation-surfaces.test.ts (4 cases: search_exact, entity + context_pack, volunteer_context, proactive brief) and +16 lines in test/reflex-private-visibility.test.ts. Tally row surfaces 4 added (rust-tally, rust-managed-tally, postgres-unit-arms).
- Fix: src +76 -13 over 7 files (search-exact, entity-card, proactive-brief, retrieval-reflex, volunteer, insights, timeline-source-blocks) plus plugin regen 26/26.
- retrieval-reflex takes the filter by DI (`withoutHiddenBullets`), supplied only by the volunteer_context op: a visibility import broke the slim OpenClaw plugin bundle (`Browser build cannot import Bun builtin: "bun"`).
- Green: surfaces 4/0 x5 arms; reflex-private-visibility 20/0 pglite+pg. Revert-red: surfaces 0p/4f x5; reflex-private-visibility 18p/2f.
- Residuals: compile-view.ts:293/394 (local CLI only); recall-needed.ts:160 (local turn_context lane); local world-only reflex lanes unfiltered (DI only on the op); search_exact over-drops chunks on pages with hidden blocks it cannot locate (text <16 bytes or not unique).

## access-labelled-only regression (from 1782148e6b): DONE. 5e8f7005ff red, 28bec957b6 fix
- Cause: the facts arm returns saved-fact rows with result_type 'fact' and page_id 0. withoutHiddenCitationChunks batch-read page 0, found none, and dropped every fact hit for remote readers.
- Fix (+4 -1, hidden-citation-chunks.ts): fact rows skip the page read and pass.
- Red test: 4th case in hidden-citation-chunks.test.ts (tally 3 -> 4). Red 3p/1f x5; green 4/0 x5; access-labelled-only 35/0 pglite+pg (was 31p/4f). Revert-red 3p/1f x5 and 31p/4f.

## COST-2 (ruling EMBER-mu-r13-COST-2): DONE. 9c2b2a0fac red, e809692397 fix
- Before (debug cargo, copies of one record, 2 KB body + timeline): 2k pages = 6.6 MB read, ~80 ms; 10k pages = 33 MB, ~406 ms. Linear. Release, 10k: whole decode 28 ms, end to end 68 ms. Extrapolated to 417k pages: ~1.4 GB and ~2-3 s per request.
- Postgres before (10,001 pages): Seq Scan on pages, Rows Removed by Filter 10001, 14.6 ms (read) / 3.9 ms (access).
- Design (no format change): ANY_HIDDEN_MAX_PAGES = 1000 (Rust pub const, TS export). More than 1000 page rows answers true (caller runs its full check; answers unchanged, fail closed). Up to 1000 rows judged exactly. Order independent, so engines stay in parity.
- Rust: paged walk (256 keys) over the source page prefix; stops at the first hidden page or row 1001.
- SQL: `CASE WHEN EXISTS (... source_id=$1 OFFSET 1000 LIMIT 1) THEN true ELSE EXISTS (... AND NOT policy LIMIT 1) END`.
- After, cargo debug: 2k and 10k pages both read 1025 records / 3,385,549 bytes, ~30 ms (vs 80 / 406 ms whole decode).
- After, Postgres EXPLAIN: 10,001 pages = Index Only Scan rows=1001, Heap Fetches 0, ELSE never executed, 0.09 ms. 1,000 pages (member read policy) = Index Only Scan rows=1000, then Index Scan idx_pages_source_id with Rows Removed by Filter 1000, 1.09 ms.
- Parity timings at the cap: pglite ~7.8 ms, postgres ~4.3 ms, rust ~6.5 ms.
- Source exactness: hiddenBlocks resolves via resolveSlugWithAlias(block.source, sourceId); remoteTargetHidden calls readPageHiddenFromCaller(sourceId, slug) only; remoteSourceHidesAnyOnce memoises per request and source, true on error (src/core/persistence/page-visibility.ts:320-334).
- Residual: on sources with more than 1000 pages the COST shortcut never fires, so remote segmented evidence, get_chunks and get_page read the page whole as before COST.
- DECISION offered: a write-time key family of hideable pages (storage-format change) would bring the shortcut back on large sources.
- Verify: cargo cost_tests 3/0, page_visibility 15/0, access_flag 10/0; fmt diffs only in untouched files. 5 arms: page-visibility 10/0, segment-fallback 11/0, chunks 4/0, surfaces 4/0, served-remote-pages 4/0, -policy 5/0. pglite+pg: read-cost 4/0, segmented-evidence-read-cost 1/0, segmented-hidden-citation 5/0, segmented-evidence 5/0, access-labelled-only 35/0, sql-pin 23/0. Wide sweep 123 rows, 0 fail.
- Revert-red (src restored from 9c2b2a0fac, addon rebuilt): cargo 0/3; page-visibility 9p/1f x5; sql-pin 19p/4f.
- Gates: typecheck, regen, ratchet, census, rust-parity-tally 8/0 pass. Known pre-existing: modsize, fnsize, engine-surface-coverage 10p/1f, raw-sql-pins 730p/4f. coverage.tsv was stale by 3 counts; refreshed in ea86d8eef1 (coverage.test 6/0).
- Pushed ff e0ae736195 -> ea86d8eef1.

## RULING EMBER-mu-r13-D1 = B (2026-12-11): round 13 closed
- Keep the 1,000-row cap in Unit B. No storage-format change in Unit B. Option A (write-time index of hideable pages) is a separate TODO and lands with the other format-changing work, so the evidence epoch resets once.
- Named case: Garry's brain has about 417k pages in one source. On that brain the COST shortcut never fires, so segmented evidence for a remote reader still reads the page whole until A lands.
- READY ea86d8eef1 accepted. Next: the Gemini delta round reviews b4bebcff9e..ea86d8eef1; a new owner session takes its findings. Nothing more goes to vorflux/mu-unitB from this session.
