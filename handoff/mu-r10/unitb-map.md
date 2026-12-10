# Unit B implementation map (read-only, HEAD 51bb7f257c, /var/tmp/wt-mu14)

Scope: locate code and tests for N3-4 .. N3-9, C3-4 .. C3-9, C3-10 and earlier partial ids. No files edited, no tests or builds run.

## Summary (takeaways)

- We learned that the N3-4 over-drop and the master privacy over-drop share one root: `withoutHiddenCitationHits` decides keyword hits with raw `includes` on a home-made stem. You should replace that with one engine-backed predicate: "does this visible text plus title match this websearch query" evaluated by Postgres-family FTS (`to_tsvector('english', gbrain_fts_input(x)) @@ websearch_to_tsquery('english', q)`), with a Rust equivalent built from `tsearch.rs` (`to_tsvector_in`, `websearch_to_tsquery`, `ts_matches`).
- We learned the Rust engine has no generic "match arbitrary text" napi method. The primitives exist in `gbrain-store` (`pub(crate)`), so a new small napi method is needed for the served/embedded arm. The lowest-risk path is a pure-JS predicate for PGLite/Postgres plus a Rust store method for the Rust arm, or a single napi function that both call.
- You should fix N3-6 and N3-7 at the source (wrong caller authority, wrong generation, split headers), and replace the N3-9 OR-assertion and unreachable served branch with a real served-arm check.
- Definitions for C3-4..C3-9 and C3-10 were found in the 2026-12-10 review transcript (see Appendix A). The NM/CNEW/NN/R1/N4/N6/N8 ids are defined there too.

---

## 1. N3-4 (+ CNEW-4, part of C3-6): evidence.ts over-drop

**Current location**
- `src/core/search/evidence.ts:153-178` `withoutHiddenCitationHits(ctx, p, rows)`.
- `src/core/search/evidence.ts:180-194` `queryLexemes(query)`: strips quotes/punctuation, drops tokens under 2 chars, strips `ing|ed|es|s` suffix, collapses a double final letter. Returns lexemes.
- Keyword-only gate at lines 170-173: `lexemes.every(lx => haystack.includes(lx))`, where haystack = `${visible}\n${title}`.toLowerCase().

**What is wrong**
- Raw substring match on a crude stem. Valid public hits drop: `studies` -> `studi` (no `studi` substring in `study`-text), `cities` -> `citi`, `management` -> `manag` after the stripping pass, and `alpha -excluded` keeps `excluded` as a required lexeme even though it is a negation. Stopwords like `the`/`and` in OR queries are also required.
- The same substring oracle lets a member infer hidden words (C3-6), which is why the fix must use the engine's own FTS rather than a second matcher.

**Engine capability, per arm (what can answer "does this text match this query")**
- PGLite and Postgres: both use `to_tsvector('english', gbrain_fts_input(text)) @@ websearch_to_tsquery('english', q)`. The SQL shape is already used in `src/core/postgres-engine.ts:3559-3577` and `src/core/pglite-engine.ts:3558-3565, 3750-3757`. `getFtsLanguage()` lives in `src/core/fts-language.ts:55` (default `english`, env `GBRAIN_FTS_LANGUAGE`). `gbrain_fts_input` is defined in `src/core/fts-language.ts:154`. Query operators (exclusions) are compiled by `src/core/search/query-operators.ts`: `parseQueryOperators` (line 452) and `compileVariantWebsearchQuery` (line 692). For the predicate, pass the query through `compileVariantWebsearchQuery` or use the raw query, because websearch already understands `-word` and `"phrase"`.
- Embedded and served Rust: no napi method takes arbitrary text. The matching primitives are in `rust/crates/gbrain-store/src/keyword/tsearch.rs`: `to_tsvector_in(FtsConfig, &str)` (line 382), `websearch_to_tsquery(&str)` (line 1054), `ts_matches(&TsVector, &TsQuery)` (line 1585), and `fts_input(&str)` (line 464, mirrors `gbrain_fts_input`). `facts/trust.rs:404-412` already uses exactly this pattern (`to_tsvector_in` + `ts_matches`) for in-process facts matching, so the Rust side has precedent. Those functions are `pub(crate)`, not napi-exported.
- Engine SQL access: `engine.executeRaw` (src/core/engine.ts:531). The Rust engine does not support it for member reads (refuses under managed hold, `src/core/rust-engine/store-members/managed-hold.ts` pattern), so the Rust arm cannot use the SQL route.

**Proposed minimal reusable helper**
- New file: `src/core/search/visible-match.ts`.
- Signature:
  `export async function textMatchesQuery(engine: BrainEngine, text: string, query: string): Promise<boolean>`
- Behavior: empty query -> true. Implementation on SQL engines: `engine.executeRaw<{ m: boolean }>("SELECT to_tsvector('${lang}', gbrain_fts_input($1)) @@ websearch_to_tsquery('${lang}', $2) AS m", [text, query])`, language from `getFtsLanguage()` (validated, same as the engines do). Rust arm: needs a new napi method `text_matches_query(text, query, lang)` that calls `to_tsvector_in` + `websearch_to_tsquery` + `ts_matches` in `gbrain-store` (new `pub fn` in `keyword/tsearch.rs` or a small `keyword/text_match.rs`, plus wiring in `rust/crates/gbrain-napi/src/families/keyword.rs`, plus a line in `src/core/rust-engine/members/content.ts` family map under `keyword_search`).
- Alternative with no new napi: have the Rust arm answer with its existing `searchKeywordChunks`/`searchKeywordPages` restricted to the single page id (the keyword statement already runs `websearch_to_tsquery`). This is less direct and costs a query per hit, so the napi method is preferred.
- Use: in `withoutHiddenCitationHits`, replace lines 169-173 with `if (row.keyword_hit === true && lexemes... )` becomes `if (row.keyword_hit === true && !(await textMatchesQuery(ctx.engine, visible + '\n' + (row.title ?? ''), query))) continue;` Note the title is already included in the haystack. A title-only match works through `to_tsvector(title)` as the concatenation; to keep it identical to the indexed `search_vector` (title weight A, chunk weight B), compute `to_tsvector(title) || to_tsvector(visible)` in SQL.
- Remove `queryLexemes` (lines 180-194) once the helper lands; grep confirms it is used only here.
- Reuse for the master privacy over-drop: the same helper is the call site for any other "keyword hit still matches the visible text" gate.

**Existing tests to extend**
- `test/extract-timeline-member-privacy.test.ts:556-...` (D2/D4 "around_chunk and keyword search stay clean without a match oracle", arms via `for (const arm of arms)`, `servedArmStop` at 565). Add cases `studies`, `cities`, `management`, `alpha -excluded` for the member (public hit must survive).
- `test/search-keyword-evidence-label-gbra449.test.ts`, `test/websearch-dash-runs.test.ts`, `test/search-keyword-paging.test.ts` for parser parity; `test/engine-parity/keyword-visibility.test.ts` for the parity harness.
- No existing test calls `withoutHiddenCitationHits` directly (grep: none in `test/`). A unit test on the helper with the three arms is the right addition.

**Arms the test must cover**: PGLite, Postgres 17, embedded Rust (`GBRAIN_TEST_RUST_ARM=1`), served Rust (`GBRAIN_TEST_RUST_SERVED=1`; keyword search on served is reachable, so do not gate it behind `servedArmStop`), and the served config (member key) for the member-visible answer.

**Source-line estimate**: helper 35 lines, evidence.ts change -20 lines net (queryLexemes removed), napi method + Rust `pub fn` ~40 lines, content.ts family entry 1 line. Total ~70 source lines.

---

## 2. N3-5 (+ CNEW-5 / N4-C4 part): page-edit.ts mid-line cross-boundary edit

**Current location**
- `src/core/persistence/page-edit.ts:545-552`: the `cross` branch of `applyPageEdits`. The left piece (`firstSeg`) gets `canonical.slice(0, localA) + new_text`. The right piece (`lastSeg`) gets `canonical.slice(localB)`.
- Context: `src/core/persistence/page-edit.ts:530-553` runs right-to-left over `allowed` matches. The hidden blocks between `cross.first` and `cross.last` are not re-inserted, and the remainder of `lastSeg` is glued onto the hidden citation line when the match ends mid-line.
- Restoration: `src/core/timeline-source-blocks.ts:47-75` `restoreSourceBlocks` appends any missing hidden block at the end (`parsed[column] + '\n' + block.text`), which is the duplicate the review saw.
- Caller: `src/core/persistence/page-mutations.ts:636` (`restoreSourceBlocks(ctx.engine, sourceId, slug, timelineContent, snapshot.page, ...)`) and `src/core/persistence/preserve-page-hidden-content.ts:12`.

**What is wrong**
- After a cross-boundary replacement, `lastSeg.canonical.slice(localB)` is non-empty and begins mid-line. When the hidden block is the segment just before it, the remainder is appended onto the hidden block's last line. On save, `restoreSourceBlocks` sees the block text no longer equals the stored block (the glued remainder is part of it) and appends the original block again, so the page holds the block twice and the member's visible text loses the remainder.

**Proposed minimal fix**
- In the `cross` branch, when `localB < lastSeg.canonical.length` and the piece before it (`cross.last` previous segment, which is the hidden block) does not end in `\n`, prefix the remainder with `\n` in the right piece, or equivalently ensure the replaced left piece ends with a newline when the next segment starts mid-line. Concretely: `nextSegments[cross.last.index] = text((lastSeg.canonical.slice(localB)))` stays, and `nextSegments[cross.first.index]` gets `+ (remainder && !/\n$/.test(newLeftText) ? '\n' : '')` only when the first piece is the hidden block's predecessor. Keep the change inside this branch (roughly 4 lines).
- Also make `restoreSourceBlocks` (`timeline-source-blocks.ts:57-62`) compare a block by `source` and `text` with a trailing-newline-normalized comparison, so a block that already exists in the body is not appended again.

**Test file**
- `test/engine-parity/hidden-edit-boundaries.test.ts:121-147` ("an edit whose old_text runs across a hidden citation bullet applies to the visible view"). Extend with a mid-line variant: old_text ends mid-line after the bullet, assert the stored body has exactly one copy of the hidden bullet and the remainder starts on its own line.
- Existing `test/extract-timeline-member-privacy.test.ts:359-...` ("hidden citation restoration leaves the caller intent and empty guard intact") covers `restoreSourceBlocks`; add the duplicate-check there.

**Arms**: PGLite, Postgres 17, embedded Rust, served Rust (through `startServeHttp` as the existing test does), served config with member key. The parity harness `parityTest(...)` already runs all arms for this file.

**Source-line estimate**: 8 lines (page-edit.ts) + 6 lines (timeline-source-blocks.ts) = ~14.

---

## 3. N3-6 (+ CNEW-6 / C3-7): page-append.ts tail guards

**Current location**
- `src/core/persistence/page-append.ts:176-192` `admitPageAppend` catch path: `regionTail(ctx.engine, snapshot, intent.region)` is called for the error receipt and filtered with `!(ctx.remote !== false && found.guarded)`.
- `:195-211` `segmentedRegionTail(engine, sourceId, page, region)`: returns raw `bytes` and `guarded`. Called from `:565` (checkTail in prepareSegmentedSplice) and `:587` (via regionTail for inline).
- `:213-220` `regionTail` (segmented branch line 216; inline branch lines 217-226). The inline branch calls `regionHoldsHiddenCitation`, which runs `remoteTargetHidden(engine, true, sourceId, at)` at `:232-233`. `remoteTargetHidden` with `remote=true` and no `memberAccessOnly` applies the reader's policy, not the caller's authority. That is why owners and authorized readers get `tail_changed`.
- `:555-562` `checkTail`: `if (expectedTail && ((remote && tail.guarded) || sha256Hex(tail.bytes) !== expectedTail)) throw tailRefusal(...)`. The `guarded` bit is computed without caller access.
- `:565` segmented path calls `segmentedRegionTail`, and `checkTail(tail)` runs. This path does not check `remote` for the leak in the error receipt (`tailChangedError` at `:238-247` includes `current_tail_sha256`).

**What is wrong (N3-6 a-c, C3-7)**
- (a) Owner append refused: `regionHoldsHiddenCitation` is evaluated with the reader's policy, not the caller's CallerAccess. An owner whose append is legitimate is refused `tail_changed`. Fix: pass the caller's access (memberAccessOnly semantics or `withCallerAccess` from `persistence/page-advisories.ts:223-...`/`CallerAccess`) into `regionHoldsHiddenCitation`, and skip the guard when `ctx.remote === false` or the caller is the owner.
- (b) `segmentedRegionTail` (`:195-211`): has no hidden-citation check at all, so a segmented page's tail is not guarded for `labelled_only` members. It also returns `current_tail_sha256` from raw bytes in the receipt (`tailChangedError` via `admitPageAppend`). Fix: compute `guarded` for segmented regions with the same `regionHoldsHiddenCitation` (use the segmented text of the tail bytes), and withhold the digest in `tailChangedError` when `found.guarded`.
- (c) Weak test, not vacuous (checked with node against the literal from the file): `test/extract-timeline-member-privacy.test.ts:626`:
  `expect(guess.text).not.toMatch(/current_tail_sha256\"?:?\\s*\"?[0-9a-f]{64}/);`
  The regex matches plain JSON (`"current_tail_sha256":"<64 hex>"`) and the `key: value` form, so it does catch those. It misses the double-escaped form (`\"current_tail_sha256\":\"<hex>\"`), which a nested JSON string would produce. Also the test only runs when the guess is refused, and it has no positive control, so a regression that changes the key name or the spacing would pass silently. Fix: assert on the parsed receipt (`JSON.parse`, then `current_tail_sha256` is absent or null when `tail_region` is guarded), add a 64-hex scan on the raw text that also covers `\"`, and add a positive control: the owner's refused append on the same page does return the digest, so the scan is proven to match when a digest is present.

**Test file**: `test/extract-timeline-member-privacy.test.ts:609-634` (D8 block). Also `test/large-pages/append-concurrency.test.ts` for owner-append parity (it already covers `tail_changed` with owner reads at 75-93).

**Arms**: PGLite, Postgres 17, embedded Rust, served Rust (D8 currently skipped on served via `servedArmStop` at 610), served config for owner, member, labelled_only.

**Source-line estimate**: ~35 lines in page-append.ts (regionHoldsHiddenCitation with caller access, segmented guard, receipt withholding) + ~12 lines of test fix.

---

## 4. N3-7 (+ CNEW-3, NN8, C3-8): segmented reads, edition generation, body:'none'

**4a. valid-time-read.ts editionView checks the live generation**
- `src/core/ops/valid-time-read.ts:209-236`. Line 230 calls `assertSegmentedReadsPermitted(ctx, { id, source_id } as never, undefined, meta.revision)`, which opens the body with `openSegmentedBody(engine, { pageId, pin: { revision } })`, i.e. the live generation (no `generation` pin). Line 231 uses `e.generation` for `openSegmentedBody`, but line 230's guard uses the live generation.
- Lines 232-233 catch any error and return `'gone'`, so a `permission_denied` from the guard is swallowed into `edition_pruned`. Fix: pass `e.generation` into the guard (extend `assertSegmentedReadsPermitted` to accept `generation`), and rethrow `permission_denied` (only map real "gone" errors to `'gone'`).

**4b. assertSegmentedReadsPermitted scans segments, not joined split headers**
- `src/core/ops/get-page-body.ts:718-723`: `texts` is one entry per `body.rows` segment and each is run through `assertNoHiddenSourceBlocks` individually. A citation block split across two segments (a header in row N, bullets in row N+1) never parses as a block in either segment, so it is missed.
- Fix: join per region in `body.rows` order before scanning, i.e. group rows by `region`, concatenate their texts with `\n` (matching how `segmentedReadDocument` reassembles), then call `assertNoHiddenSourceBlocks` once per region. Keep one call so the hidden check matches what a window read would see. About 6 lines.
- The same function is called at `:744-746` (`segmentedWindows` path) and `pages.ts:209, :320`, `page-mutations.ts:663`, `valid-time-read.ts:230`.

**4c. pages.ts:209 refuses segmented body:'none'**
- `src/core/ops/pages.ts:209`: `if (isUntrustedReader && isSegmentedPage(page)) await assertSegmentedReadsPermitted(ctx, page, undefined, snapshot!.revision);`. This runs before `body:'none'` is handled, so `body:'none'` on a segmented page with a hidden citation is refused. Yet `get-page-body.ts:549` (the `tailDigest` path for `mode === 'none'`) is designed for exactly this case (the D8 digest is withheld by `containsHiddenSourceBlock` when hidden). Fix: skip the `assertSegmentedReadsPermitted` call when `req.mode === 'none'` (the `tailDigest` already guards the digest), or move the guard into `readPartialBody` only for `window`/`grep`/`fetch` modes. Check `pages.ts:248` (`segmentedFullReadError`) still refuses the full body.

**4d. zero tests for recall, assemble_evidence, queryFillPage, fetch, segmented reads/edits under hidden citations**
- Existing related files: `test/large-pages/segmented-evidence.test.ts` (182 lines; segmented evidence, no hidden citations), `test/large-pages/segmented-evidence-read-cost.test.ts`, `test/large-pages/edit-segmented.test.ts` (line 128 already checks `tail_sha256` for FENCED segmented pages; not hidden citations), `test/large-pages/segmented-get-page-parity.test.ts`, `test/known-as-of-hidden-citation.test.ts`, `test/engine-parity/hidden-edit-boundaries.test.ts` (inline only).
- Add: a new `test/large-pages/segmented-hidden-citation.test.ts`. Cases: (1) a segmented page with a split header across segments, member `get_page lines`/`grep`/`fetch` refuses or omits the hidden block; (2) member `valid_time` as_of read of a pinned older generation is answered, not `'gone'`; (3) `body:'none'` on a segmented page with hidden citation returns `tail_sha256` absent (D8) and not an error; (4) `recall`, `assemble_evidence`, `queryFillPage` (search.ts:1241) never surface hidden text and keep public hits.
- Entry points: `recall` -> `src/core/ops/facts.ts:567-575`; `assemble_evidence` -> `src/core/ops/search.ts:1332`; `queryFillPage` -> `src/core/ops/search.ts:1241-1243`; `fetch` -> `src/core/ops/get-page-body.ts` `readPartialBody` (grep/fetch branch, line 744).

**Arms**: PGLite, Postgres 17, embedded Rust, served Rust, served config with member key (the segmented paths need the member-key served harness; mirror `test/extract-timeline-member-privacy.test.ts` `startServeHttp`).

**Source-line estimate**: valid-time-read.ts ~8 lines; get-page-body.ts ~10 lines (join per region + generation param); pages.ts ~2 lines. Total ~20 source lines. Tests: new file ~180 lines (not counted).

---

## 5. N3-9 test part (+ CNEW-8, N8, C3-10): extract-timeline-member-privacy.test.ts served branch

**Current location**
- `test/extract-timeline-member-privacy.test.ts:393`: `if (servedArmStop(arm)) return;` at the top of the test body, where `servedArmStop` (line 392) is `arm === 'rust' && process.env.GBRAIN_TEST_RUST_SERVED === '1'`. Because of that early return, the served branch at 433-441 can never run when `served === true`.
- `:431-443`: `const served = process.env.GBRAIN_TEST_RUST_SERVED === '1';` then `if (arm === 'rust' && served)` is dead code.
- `:436-438` (served branch): `expect([answer?.ok === true, answer?.code === 'engine_capability_missing', answer?.text.includes(member) === true]).toContain(true);` is an OR (any of the three being true passes). It also does not assert the served answer is one of the allowed outcomes distinctly.

**Change**
- Remove the early return for the served arm in the test at 393, or split it: keep `servedArmStop` only for the HTTP-session setup steps (`memberKey`, `startServeHttp`) that the D12 pin says cannot run, and let the `answers` loop run (which calls `rawCall` on the served wire). Alternatively, move the served-only assertions into their own `test(...)` with the early return on the non-served arm.
- Replace the OR with an exact expectation per row: `expect(answer.ok).toBe(true)` when `served` is false; when served is true, expect `answer.ok === true` OR `answer.code === 'engine_capability_missing'` as two explicit `expect`s with a message, and assert `answer.text` contains `member` only when `ok` is true. Do not use `.toContain(true)` on an array of booleans.
- Remove the dead `if (arm === 'rust' && served)` branch once the early return is removed, or keep it reachable.

**Arms**: embedded Rust, served Rust (the served branch is what this changes), PGLite and Postgres unchanged.

**Source-line estimate**: 0 source lines. Test lines ~15 changed.

---

## 6. C3-4 .. C3-10 (Carbon round 3) definitions and locations

Definitions were read from the 2026-12-10 review transcript `/memory/sessions/20261210T072840Z-6cd2dc83-8691-4a2a-aed5-c5eb1cf8fd55.jsonl` (see Appendix A for the rows). The git-stored files named in the brief (`scripts/tmp/mu10-r8-state.md`, `handoff/mu-r9/HANDOFF.md`, `origin/vorflux/mu10-delta-review-evidence`) do not contain the ids: `git show b953cb48...:scripts/tmp/mu10-r8-state.md` names them only as scope, and the HANDOFF commit `6a5662b8` has no `handoff/mu-r9/HANDOFF.md` and `git ls-tree origin/vorflux/mu10-delta-review-evidence` is not present in this clone.

| id | finding (one line) | file:line |
|---|---|---|
| C3-4 | search_exact, entity, context_pack, volunteer_context, compile_context, proactive-brief revision diffs leak hidden bullets verbatim | `src/core/ops/search-exact.ts:156-178`, `src/core/context/retrieval-reflex.ts:544,594-627`, `src/core/verbs/entity-card.ts:691`, `src/core/context/proactive-brief.ts:480-506`, `src/core/context/compile-view.ts:293,394` |
| C3-5 | multi-chunk oversized dated citations leak continuation chunks across get_chunks, around_chunk_id, search, query, recall, assemble_evidence | `src/core/ops/chunks.ts:85-88`, `src/core/ops/get-page-body.ts:450`, `src/core/search/evidence.ts:159`, `src/core/chunkers/bullet-chunks.ts:113-115`. Brief says C3-5 is "DECISION FIRST" (size/design decision) |
| C3-6 | search/query leak 1-bit keyword oracle via count/notice blocks and substring matching; queryLexemes false-drops public hits | `src/core/ops/search.ts:800,809,816,865,1032-1036,1062,1290`, `src/core/search/evidence.ts:166-189`, `src/mcp/dispatch.ts:474,492` |
| C3-7 | D8 append precondition refuses authorized readers, grades labelled_only SHA guesses, leaks current_tail_sha256 on segmented pages | `src/core/persistence/page-append.ts:183-185,195-237,565,587` |
| C3-8 | segmented get_page breaks body:'none'; valid-time-read wrong generation and swallows permission_denied; applyPageSectionEdit leaks protected_fence_in_section | `src/core/ops/pages.ts:209`, `src/core/ops/get-page-body.ts:718-723,744`, `src/core/ops/valid-time-read.ts:228-236,314`, `src/core/persistence/page-edit.ts:725-734` |
| C3-9 | test/rust-parity-tally.test.ts fails 2 CI assertions; four fold-round files have zero discriminating tests | `test/engine-parity/rust-tally.tsv:225-227`, `test/engine-parity/rust-managed-tally.tsv`, `test/extract-timeline-member-privacy.test.ts` |
| C3-10 | served branch unreachable in extract-timeline test; auth.member undefined record-less frames | `test/extract-timeline-member-privacy.test.ts:393,453-455` (served branch at 434 in current HEAD) |

Note on C3-5: the review text says "DECISION FIRST" in the mu10-r8 notes. It is a design decision for multi-chunk oversized citations (whether continuation chunks of a hidden dated bullet are hidden as a group). Not a pure code fix. Ask the main agent to get that decision before implementing.

### C3-8 subpoints (from the review)
- `page-edit.ts:725-734` `applyPageSectionEdit` throws `protected_fence_in_section` when a replaced section contains a hidden bullet. Fix: treat hidden blocks as not-editable-by-existence: return the same error as an unknown section (the same as `within` stays in stored bytes, `hidden-edit-boundaries.test.ts:148-165`). About 6 lines. Test: extend `test/engine-parity/hidden-edit-boundaries.test.ts:148` (old_text inside a hidden citation block refuses like an unknown old_text) to a section edit.
- `page-edit.ts:725-734` is the section path. `applyPageEdits` (inline, :331-553) is already closed on all 5 arms per the review.

### C3-4 / C3-6 fix sketch (not in N3 list, but same helper)
- All keyword-hit surfaces above should call `withoutHiddenCitationHits` (the helper in section 1) or the shared `textMatchesQuery`. `search_exact` (`search-exact.ts:156-178`) and `proactive-brief.ts:480-506` do not call it today.
- Count/notice oracle (C3-6): `search.ts:800,809,816,865,1032-1036,1062,1290` emit count notices computed before the hidden filter. Fix: compute counts after `withoutHiddenCitationHits`, or drop the count notice when any row was filtered. Test: extend `test/extract-timeline-member-privacy.test.ts:556-...` with a count-equality case for hidden-word and absent-word queries on the member arm.

---

## 7. Earlier partial ids (verdict table in the 2026-12-10 review, transcript 20261210T072840Z-6cd2dc83)

| id | status in review | text (short) | file:line |
|---|---|---|---|
| NM1 | PARTIAL | Bogus group + owner, bound member:null refused; `list_skills`/`get_skill` tested; but `access: own` widens narrowed claims (C3-1), unbound member:null broken (C3-2), group drift | `src/core/rust-engine/served/remote-claim.ts:131-155`, `src/core/rust-engine/owner-ipc/owner-ops.ts:142-161` |
| NM3 | PARTIAL | `recall` calls withoutHiddenCitationHits but no tests call recall; the declarations.scan pre-filter in query/search runs before the hidden filter | `src/core/ops/facts.ts:567`; `src/core/ops/search.ts:416` (scan call), `:850` (DeclarationMemo created), review cites `:848,878` |
| CNEW-1 | PARTIAL | remote-claim.ts diverges from authority.ts on group add/revoke, unbound member:null, narrowed-claim widening, member:undefined skip (N3-1..3) | `src/core/rust-engine/served/remote-claim.ts:135-154`, `src/core/persistence/authority.ts:75,414-438` |
| CNEW-2 | PARTIAL | Stale-write test: served-vs-SQL mask on get_write_request / list_write_requests (C3-3) | `test/extract-timeline-member-privacy.test.ts:468-509` (mask at :485,489,491) |
| CNEW-3 | PARTIAL | Wired on named ops; segmented guard unjoined, body:'none' refused, wrong generation, zero D3 tests (N3-7) | `src/core/ops/facts.ts:567`, `src/core/ops/search.ts:1250,1341`, `src/core/ops/pages.ts:209,320`, `src/core/ops/get-page-body.ts:718-723` |
| CNEW-4 | NOT CLOSED | queryLexemes false-drops public FTS hits (stopwords, stems, `alpha -excluded`) (N3-4) | `src/core/search/evidence.ts:166-189` |
| CNEW-5 | NOT CLOSED / PARTIAL | cross-boundary mid-line edit glues remainder onto hidden line and duplicates block (N3-5); applyPageSectionEdit leaks fence (C3-8) | `src/core/persistence/page-edit.ts:545-552`; `:725` |
| CNEW-6 | NOT CLOSED / PARTIAL | page-append owner refused tail_changed; segmentedRegionTail unguarded; test passes with page-append reverted (N3-6) | `src/core/persistence/page-append.ts:195-237,565,587` |
| CNEW-7 | NOT CLOSED | `test/rust-parity-tally.test.ts` fails 2 assertions (rust-tally.tsv:225-226 unsorted; rust-managed-tally.tsv missing rows) | `test/engine-parity/rust-tally.tsv:225-226`, `test/engine-parity/rust-managed-tally.tsv` |
| CNEW-8 | PARTIAL | Served branch dead behind servedArmStop; OR assertion (N3-9) | `test/extract-timeline-member-privacy.test.ts:393,431-443` |
| NN7 | PARTIAL | D10 window alignment test passes on all arms; readPageDocument(visibleBody) row_num overlay still relies on post-filter body | `src/core/ops/get-page-body.ts:750`, `test/extract-timeline-member-privacy.test.ts:638-668` |
| NN8 | NOT CLOSED / PARTIAL | zero segmented hidden-citation tests; valid-time-read checks live generation; pages.ts body:'none' refused (N3-7) | `src/core/ops/valid-time-read.ts:228-236`, `src/core/ops/pages.ts:209`, `src/core/persistence/page-mutations.ts:641` |
| R1 N2 / C1 / C2 | CLOSED (cross-member rebinds, 5/5 arms); PARTIAL on record-less `auth.member:undefined` (N3-3) | `src/core/rust-engine/served/remote-claim.ts:137-139`, `test/engine-parity/stale-credential-binding.test.ts:69-125` |
| N4 / C4 | PARTIAL | inline applyPageEdits closed on 5 arms; applyPageSectionEdit leaks protected_fence_in_section (C3-8) | `src/core/persistence/page-edit.ts:331-553,725` |
| N6 / C5 | PARTIAL | inline get_versions, known_as_of, as_of, single-chunk get_chunks filtered; search_exact, entity/context_pack, multi-chunk citations and count notices still leak | `src/core/ops/admin.ts:337`, `src/core/ops/known-as-of.ts:132,195`, `src/core/ops/chunks.ts:87`, `src/core/ops/get-page-body.ts:718-723` |
| N8 | PARTIAL | Served-only named gap (readInlinePageRegions, listValidTimeIdentities, listVersionTrustTiers, listWantedPages) with unreachable served check (C3-10) | `test/extract-timeline-member-privacy.test.ts:393,449-462` |

Closing commits: the verdict table names no closing commit for any of these ids. The brief's "name the closing commit" rule is unanswered in the review, so each stays PARTIAL or NOT CLOSED.

---

## 8. Size estimate (source lines, tests excluded)

| item | source lines |
|---|---|
| N3-4 helper + evidence.ts + Rust napi method + family entry | ~70 |
| N3-5 page-edit.ts cross-branch + restoreSourceBlocks compare | ~14 |
| N3-6 page-append.ts caller authority, segmented guard, receipt withholding | ~35 |
| N3-7 valid-time-read, get-page-body join/generation, pages.ts none | ~20 |
| N3-9 test only | 0 |
| C3-8 applyPageSectionEdit hidden-block error | ~6 |
| C3-6 count-notice after filter (search.ts) | ~15 |
| C3-4 search_exact / proactive-brief / entity keyword surfaces | ~25 (estimate; not verified line by line) |
| **Total (excluding C3-5 decision, C3-9 tally files, NM/CNEW-1/2 authority work)** | **~185** |

Total is far below the ~2K gate for the listed items. The ~2K gate is at risk only if C3-5 (multi-chunk chunk hiding across get_chunks/search/recall) is included, since that touches the chunker and bullet-chunks path, or if NM1/CNEW-1 (remote-claim.ts authority rewrite, 3 items) is pulled in. Those two are not estimated here (not read in depth).

---

## Appendix A: Quoted verdict rows (2026-12-10 review)

- C3-4 MUST: "Hidden citation bullets leak verbatim through search_exact, entity, context_pack, volunteer_context, compile_context, and proactive-brief revision diffs"
- C3-5 MUST: "Multi-chunk oversized dated citations leak private continuation chunks verbatim across get_chunks, get_page { around_chunk_id }, search, query, recall, and assemble_evidence" (review note: DECISION FIRST)
- C3-6 MUST: "search and query still leak a 1-bit keyword oracle via MCP count/notice blocks and substring matching, while queryLexemes false-drops valid public stopword/stem/OR hits"
- C3-7 MUST: "D8 (append_page tail precondition) refuses authorized readers/owners, grades SHA-256 guesses for labelled_only members, and leaks raw current_tail_sha256 on segmented pages"
- C3-8 MUST: "Segmented get_page breaks body:'none', valid-time-read.ts checks the wrong generation and swallows permission_denied into 'edition_pruned', and applyPageSectionEdit leaks protected_fence_in_section"
- C3-9 MUST: "test/rust-parity-tally.test.ts fails 2 CI assertions at eb991de85a, and four fold-round fix files (facts.ts, search.ts, segmented.ts, valid-time-read.ts) have zero discriminating regression tests"
- C3-10 NOTE: "Unreachable served assertions in extract-timeline-member-privacy.test.ts and auth.member: undefined record-less wire frames" (test:393, 453-455)
- NM3 MUST: "recall calls withoutHiddenCitationHits, but reverting facts.ts to 9fd3c1f39d passes 100% (zero tests call recall; C3-9) and multi-chunk oversized citations still leak continuation chunks verbatim (C3-5)"

Source of quotes: `/memory/sessions/20261210T072840Z-6cd2dc83-8691-4a2a-aed5-c5eb1cf8fd55.jsonl` (review message, numbered items 4-9 and 21925-21929 region).

## Appendix B: Files read (no edits, no tests, no builds)

src/core/search/evidence.ts; src/core/persistence/page-edit.ts; src/core/timeline-source-blocks.ts; src/core/persistence/page-append.ts; src/core/ops/valid-time-read.ts; src/core/ops/get-page-body.ts; src/core/ops/pages.ts; src/core/search/query-operators.ts; src/core/fts-language.ts; src/core/postgres-engine.ts and pglite-engine.ts (SQL shape only); rust/crates/gbrain-store/src/keyword/tsearch.rs (signatures); rust/crates/gbrain-store/src/facts/trust.rs (precedent); test/extract-timeline-member-privacy.test.ts; test/engine-parity/hidden-edit-boundaries.test.ts; test/large-pages/append-concurrency.test.ts; /code/.uploaded_artifacts/12199-12204.md; git show of b953cb48 scripts/tmp/mu10-r8-state.md.
