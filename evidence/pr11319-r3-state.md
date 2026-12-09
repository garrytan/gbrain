# PR 11319 r3 handoff state (branch vorflux/master-privacy-r3-handoff)

Rotation r2 -> r3 handoff, written 2026-12-09 ~14:30 PST. Base: handoff 0462b6cddf
(fast-forwarded from PR head 89080e994579). Master at handoff time: ad47a64a50
(already contained in this branch). Master has since MOVED to d2a98f77cf — see
"Rulings for the successor" (a).

Work was done in worktree /code/garrytan/wt-master-privacy (branch
vorflux/master-privacy-reads) with pinned Bun 1.4.4 first on PATH
(/home/ubuntu/.cache/bun-1.4.4/bun-linux-x64). Test Postgres: docker container
`privacy-r2-pg` (pgvector/pgvector:pg16) on postgresql://postgres:postgres@localhost:5437/gbrain_test,
used one-shot with GBRAIN_TEST_ALLOW_DATABASE_URL=1. CARGO_TARGET_DIR per worktree
(/home/ubuntu/.cache/cargo-target/wt-master-privacy).

## Finding table

| # | Finding | Verdict | Where | Fail-first / fixed / isolated revert | Commit |
|---|---|---|---|---|---|
| 1 | search_exact limit/cursor used raw scan boundary: hidden-only pages consumed the limit and resume_after disclosed a page past it; hidden-only and absent phrases had different metadata | REAL (PR regression) | src/core/search/exact-scan.ts, src/core/ops/search-exact.ts | 0/4 (4 fail, both engines) -> 16/0 (whole file, both engines) -> 0/4 (source reverted, red again) | d02a06f7a3 |
| 2 | Detail-less citation bullet swallowed the following blank line and the next public line (continuation grammar); overflow fixture page dropped entirely from a denied caller's search_exact | REAL (red at handoff 0462b6cddf: 0 pass / 2 fail both engines; green on master) | src/core/timeline-source-blocks.ts citationContinuation (afterBlank) | fail-first = the pre-existing red test; fixed: counts serial file 10/0 (both engines) | 5b2aac3fa3 |
| 3 | Inline `[Source: …]` paragraphs escaped the read filter (body.includes('|') shortcut), leaking the paragraph and cited slug/date | REAL (pre-existing on master; uncovered by this PR's standard) | src/core/timeline-source-blocks.ts + inlineCitationSourceEntries in timeline-citations.ts | 6 fail / 3 pass per backend -> 56/0 (4 files) -> revert timeline-source-blocks.ts alone: 14 fail / 42 pass | 5b2aac3fa3 |
| 4 | `<!-- gbrain:materialized v1 … -->` marker above a hidden bullet stayed in the body (12-hex hash = candidate-tuple oracle) | REAL (same family) | src/core/timeline-source-blocks.ts | same run as #3 | 5b2aac3fa3 |
| 5 | streamCitationSources missed inline citations, so a segmented page whose bytes hold an inline citation to a hidden page scanned clean and delivered raw text end-to-end (denied get_page window: error false, leak true) | REAL (same family, segmented read path + save-path append guard) | src/core/timeline-source-blocks.ts | pure stream file 8 fail / 3 pass -> 17/0 across both new files, both backends -> revert source alone: 6 fail / 3 pass | d7b3b256e9 (original d463f18bf1) |
| 6 | Delivery decorations (`[observed …]` header, `[…]` omission, generated `[TypeScript] path:N-M` chunk headers) made readable evidence empty on mixed pages | REAL (PR regression) | src/core/ops/timeline-quote.ts visibleChunkTextFor | 4 fail / 2 pass both backends -> 6/0 -> revert timeline-quote.ts: 4/2; revert evidence.ts: 2/4 | 49a21dd21d |
| 7 | Delivered metadata (match_spans, line_start/end, tokens) stayed stale after the safety filter changed text | REAL (PR regression) | src/core/search/evidence.ts invalidateDeliveredMeta (redactDelivered pattern) | same run as #6 | 49a21dd21d |
| 8 | Keyless recall limit-1: raw top candidate matching only a hidden citation consumed the slot; no refill from the visible lower-ranked page; delivery aggregates stale after the final filter | REAL (PR regression) | src/core/ops/recall-collapse.ts, recall-citation.ts, facts.ts | revert recall-collapse alone: 5 red; recall-citation alone: 6 red; facts alone: red both backends -> new tests 15/0 -> byte-identity over 8 recall surfaces; suites 45/45 + 97/97 | d2a6959c98 (+241b271ea6, dfb91df435 move recount into recall-citation.ts under the size limit) |
| 9 | chronicle_last_seen leaked the newest timeline row's date/days_ago when that row cited an inaccessible page (op passed no policy; SQL had no predicate before LIMIT 1; Rust passed None) | REAL (pre-existing on master; verified same on master) | src/core/ops/chronicle.ts, src/core/engine-sql/timeline.ts, rust/crates/gbrain-store/src/timeline_queries.rs | 0/2 per arm -> 2/0 per arm; reverts: engine-sql alone 0/2, ops alone 1 pass/1 fail, Rust src alone 1 fail/1 pass -> green; neighbors 119+1skip / 35+1skip, goldens 15, sweeps 736, Rust timeline_queries 13, --lib 50 | f78baf184d |
| 10 | Edit data loss: put_page refusal hint claimed get_page include_content keeps stored text (round-trip now deletes hidden bullets); edit_page section replace silently wiped hidden-citation bytes | REAL (PR-introduced) | src/core/persistence/page-edit.ts, page-mutations.ts, page-prepare.ts | 4 pass / 18 fail -> 22/0; reverts: page-mutations alone 20/2, page-prepare alone 20/2 | 1d64c9dc10 |
| 11 | Edit receipts: before/after view, diff and retained receipt exposed hidden-citation slug/date/summary; old_text matched into hidden bytes (oracle) | REAL (pre-existing on master; uncovered surface) | same files, pageSegments hidden-citation protected segments | same run as #10 | 1d64c9dc10 |
| 12 | Standalone search_by_image returned OCR chunk text with hidden citations raw (query op's image branch had the guard) | REAL (pre-existing on master) | src/core/ops/image.ts | 0/1 PGLite, 0/2 PG -> 9/0 PGLite, 18/0 PG -> revert A: 0/1, 0/2 | f03370d388 |
| 13 | Member preview (`--as <member>`, applyRemoteReadPolicy true, remote false) showed citation text the member's own remote read drops (5 body surfaces gated on ctx.remote alone) | REAL (PR-introduced; audit answer fail-open; no byte leaves the host) | ops/pages.ts, ops/chunks.ts, ops/known-as-of.ts, ops/valid-time-read.ts, ops/admin.ts | revert B: 1 pass / 5 fail PGLite, 2/10 PG -> fixed 9/0, 18/0 | f03370d388 |
| 14 | get_versions purge-race: no source resolved -> filter skipped, raw stored text returned | REAL (declared gap; PR body promised fail-closed) | src/core/ops/admin.ts:346,354 | revert C: 1 pass / 1 fail per backend (no-race control green) -> fixed | f03370d388 |
| 15 | Append/read costs: append precondition dropped LIMIT 8 and read one readSegmentTexts call per prefix segment, ungated (local appends paid too); 2 MB region ≈ 500 statements + whole region bytes per append | REAL (PR-introduced cost regression) | src/core/persistence/page-append.ts, src/core/page-window/segmented.ts | PGLite 2/3, PG 4/6 -> 10/0 both; reverts: page-append alone red on the 2 append-cost tests, segmented.ts alone red on tailDigest test; measured 10 calls/2.4 MB -> 3 calls/451 KB local | 8f811cd257 |
| 16 | Segmented get_page read cost: whole-document citation stream on every remote read; 40 MB page cost 40 MB per read (read-cost.test.ts red at handoff: 4 fail, 1.8-3.5 s/test; green on master: 4 pass, 64-125 ms) | REAL (PR-introduced) | page-body/segmenter.ts, ingest.ts, read-range.ts, ops/timeline-quote.ts, page-body/tail-digest.ts, ops/get-page-body.ts (derived per-segment citation slugs in existing entry_state JSONB; no schema change; fail-closed full-scan fallback for rows older builds wrote) | read-cost 4 fail -> 4/0; new derived-privacy fail-first 4/0 + derivation-probe 2 fail red; hidden-citation + segmented suites 148/0 | 1fcb010163 |
| 17 | around_chunk_id on an unchanged segmented page threw page_body_segmented (fallback read guarded body fields); red at handoff, green on master | REAL (PR-introduced) | src/core/ops/get-page-body.ts aroundChunk | pinned-segmented-reads 1 fail at handoff -> 36/0 across pinned-segmented-reads + segmented-get-cli + hidden-citation-read-surfaces | 9be57e887e |
| 18 | tailDigest duplicated in page-window/segmented.ts and page-body/tail-digest.ts | cleanup | delegated segmented.ts tailDigest -> segmentedTailDigest, batched its prefix fallback | 60/0 across 5 large-pages suites | 70bc54649d, 1c77478560 |
| 19 | Room sharing: room_access judges only pages a result names; citation targets never become refs | NOTE (pre-existing granularity gap, advisory; module never changes what a caller reads) | src/core/access/room.ts:102-119,143-181 | — | not changed |
| 20 | Identifier exemptions: no leak found; one fail-open handle edge (visibleKeywordWitness handle arm runs over stored chunk text without the visible canon; membership-only for a slug the caller named, text still redacted) | NOTE pending successor re-check (b) | src/core/search/evidence.ts:295-306 | — | not changed |
| 21 | Revision races: the one fail-open race was #14 (fixed); the rest fail closed | NOTE | — | — | f03370d388 |
| 22 | Quarantine: no interaction (quarantined parent body omitted; public parent keeps its own bullets as on master) | NOTE | src/core/ops/get-page-projection.ts:42-65 | — | not changed |
| 23 | Segmented edit-path receipt leak: locateSegmentedEdits/segmentedEditDiff do not use pageSegments, so the same receipt/matching leak family exists on a segmented page's timeline | NOTE pending successor re-check (b) | src/core/persistence/page-edit.ts (segmented branch) | — | not changed |
| 24 | rustfmt: timeline.rs / timeline_queries.rs failed the format check at handoff (edition 2024 let-chains) | REAL (the brief's "Rust-format failures") | rust/crates/gbrain-store/src/{timeline,timeline_queries}.rs | cargo fmt --all --check PASS after | 5327392f5f |
| 25 | search.ts was 1506 over its 1505 ceiling at handoff | REAL (the brief's module-size failure) | src/core/ops/search.ts | extracted relationalPlanNotice into src/core/ops/search-plan-notice.ts; check:module-size PASS | 4d92b20f3e |

Also fixed during integration (not findings): shadow adapter digests refreshed
(c6729384db) because a read-guard change touched a digested adapter file; the
delivery recount test re-pointed at its new module (dfb91df435).

| 26 | Slim OpenClaw plugin build broke: the read-cost fix added `import { sourceBlocks } from '../timeline-source-blocks.ts'` to page-body/segmenter.ts; segmenter is in the plugin's static graph (via secret-store -> ingest) and timeline-source-blocks' static closure reaches modules importing `randomUUIDv7` from 'bun', which a browser-target bundle cannot import. Proven by file-by-file bisect: reverting segmenter.ts alone made the build green (all other files of that commit stayed red alone). regen:all failed at the slim plugin; master's generator builds clean. | REAL (introduced by cherry-pick 1fcb010163) | src/core/page-body/segmenter.ts, src/core/timeline-citations.ts | fix: new `bulletCitationSource(line)` in timeline-citations (the canonical per-line case of sourceBlocks' grammar, next to the regexes it reads; no second parser — block assembly stays in timeline-source-blocks), segmenter imports it from timeline-citations (already in its graph) and drops the timeline-source-blocks import; timeline-quote's derivedCitationSources import made dynamic. Plugin builds again (649283 bytes, under the 1 MB slim ceiling), 48/0 across derived-privacy, read-cost, segmented-inline, inline-entries, inline-and-markers suites; check:module-size PASS | final commit on this branch |

## The limit/cursor counts (finding #1)

- Fail-first (unfixed source): 0/4 — my two new tests x 2 engines all red
  (expected visible slug missing; hidden vs absent metadata differed).
- Fixed: 16/0 — whole test/hidden-citation-review-paging.test.ts, both engines
  (my two tests plus every existing paging/keyword/cursor test).
- Isolated source revert (exact-scan.ts + search-exact.ts back to handoff, tests kept): 0/4 — red again.

## Gates run and results (at the final handoff head)

- bun run typecheck (full, Bun 1.4.4): PASS at d7b3b256e9 (the last source-only
  head); re-run after the slim-plugin fix before pushing. (It was SIGKILLed
  several times under sibling-session memory pressure; passes when run
  standalone. Typecheck is not memory-safe to run in parallel with big test
  suites on this host.)
- bash scripts/check-module-size.sh: PASS after the search.ts extraction and the
  facts.ts helper extraction. Two conscious ratchet raises remain — see below.
- cargo fmt --manifest-path rust/Cargo.toml --all -- --check: PASS.
- cargo test -p gbrain-store hidden_source_mentions: PASS. cargo test -p gbrain-store timeline: PASS (rc 0).
- bun run check:openclaw-plugin (bun 1.4.4): PASS — 3 files, 638557 bytes. The
  handoff chain already carries a regenerated bundle; master's bundle at
  bb0f99b1c7 is stale on master (drifts by minifier renames; fails on master too).
- bun run check:regen-all: PASS (after refreshing src/shadow/adapter-digests.generated.ts).
- Targeted TS battery (both engines): 154/0 across 14 files; serial files:
  hidden-citation-exact-and-counts.serial 10/0 (the rescan test now green),
  hidden-citation-review-recall.serial 20/0; large-pages set 60/0; final inline
  streaming set 53/0.
- Full local test.yml NOT run, per the CI-carry ruling (GBRA-108): cheap tier +
  rust-addon-required + Rust engine run in GitHub after the single push; full-ci
  is dispatched by Ember main/Minder at a green head.

## The two module-size ratchet rows

- src/core/types.ts: 2406 -> 2412, reason appended to its TSV row: "+6 privacy
  read guard r2: LastSeenOpts (engine getLastSeen signature type; the filter
  runs in engine-sql/timeline.ts and rust timeline_queries.rs)".
- src/core/persistence/page-prepare.ts: new TSV row 1501 (was under the 1500
  default cap), reason: "+1 privacy read guard r2: editLockedPage passes the
  hidden citation set under the stored writer's access (grammar and guard logic
  in persistence/page-edit.ts)".
- SUCCESSOR (ruling c): try to split instead of raising. LastSeenOpts is an
  engine-interface signature type, so the gate's own rule says such fields
  cannot move — but a split that keeps the interface importing from a smaller
  module may still be possible. If a split is not reasonable, name both raises
  in the PR body as conscious raises with the reasons above.

## Rulings for the successor

(a) Master moved to d2a98f77cf (not ad47a64a50). Before the single push: one
plain --no-ff merge of d2a98f77cf or newer; then the #11305 hand check and
no-undo against THAT master. My #11305 hand check against ad47a64a50 showed
only this PR's own changes among bb0f99b1c7's files (plugins/gbrain-context-engine/index.js
regenerated, facts.ts, recall-collapse.ts); the three #11305 content files
(test/recall-question-page-search.test.ts, test/context-engine-prior-suppression.test.ts,
src/core/context/prior-context.ts) matched master. no-undo vs ad47a64a50:
PASS 0/15. Re-run both after the new merge. If the merge conflicts in
plugins/gbrain-context-engine/index.js, resolve ONLY by regenerating with bun
1.4.4 first on PATH (`bun run build:openclaw-plugin`), never by picking a side.

(b) Under the must-fix rule a fail-open privacy path is a must-fix, not a NOTE.
Re-check both against master d2a98f77cf:
  - identifier exemptions handle edge (evidence.ts:295-306): the handle arm of
    visibleKeywordWitness runs the handle predicate over stored chunk text
    without the visible canon, so a page whose handle string appears only in
    hidden-citation bytes passes the keyword witness. Membership-only for a
    slug the caller already named; row text is still redacted. My belief: same
    on master (the PR did not touch the handle arm), but I did not run a
    master-side probe. If master behaves the same, name it a pre-existing gap
    in the PR body; if this PR added/worsened it, fix with fail-first + revert.
  - segmented edit-path receipt leak (page-edit.ts locateSegmentedEdits /
    segmentedEditDiff do not use pageSegments): same receipt/matching leak
    family on segmented pages. Master had no citation filtering anywhere, so
    master leaks the same bytes; the PR did not make it worse, but under the
    PR's own standard it is an uncovered fail-open surface. Probe it on master;
    if equal, name it; if worse, fix it.

(c) The two ratchet raises above: try to split instead. If not reasonable, name
both in the PR body as conscious raises with the reasons.

## Exactly what is left (successor carries out)

1. --no-ff merge of master d2a98f77cf (or newer) into the PR branch after
   fast-forwarding it to this handoff head; resolve plugin bundle conflicts only
   by regenerating under bun 1.4.4; rerun #11305 hand check + no-undo against
   that master; rerun the cheap local gates (typecheck, check:regen-all,
   check:openclaw-plugin, check:module-size, cargo fmt, affected cargo tests,
   targeted TS tests for files the merge touched).
2. Ruling (b): probe the two fail-open edges on master; fix or name them.
3. Ruling (c): try the splits for types.ts / page-prepare.ts, or name the raises.
4. Update the PR body: new finding table (or a condensed version), the named
   pre-existing gaps (member-preview-adjacent surfaces are fixed; the two from
   (b) if confirmed pre-existing), the conscious raises if kept, and the plugin
   stale-on-master note if still true at the new master.
5. Push the PR branch ONCE. Wait for cheap tier + rust-addon-required + Rust
   engine on the exact head, then reply READY with the finding table, the head
   and its parents. No new /ship round. Someone other than the author merges;
   on gbrain, the merge goes to GBrain Minder.
6. Optional cleanups noticed, not blocking: the duplicated delivery-recount
   import path was unified; remaining NOTE items 19, 22 need no code.

## Environment notes for the successor

- Bun 1.4.4 lives at /home/ubuntu/.cache/bun-1.4.4/bun-linux-x64 (put FIRST on
  PATH; the machine default bun is 1.4.5 and produces a different plugin bundle).
- Test Postgres: docker container privacy-r2-pg on port 5437 (pgvector/pgvector:pg16),
  user/pass postgres, database gbrain_test. Use one-shot
  GBRAIN_TEST_ALLOW_DATABASE_URL=1; never a shell-profile export.
- The preinstalled gbrain CLI on this machine cannot query or run doctor
  (missing @gskills/core in the main checkout's node_modules); use the
  worktree's own frozen install.
- Never `git stash` in this repo: the stash is shared across all worktrees and
  two sibling agents lost work that way this rotation (recovered both times).
  Commit or patch files instead.
- Full typecheck needs ~12 GB heap and is SIGKILLed under parallel sibling load;
  run it standalone.
- CI-carry ruling (GBRA-108) governs the local gate set; do not run the full
  local test.yml.
