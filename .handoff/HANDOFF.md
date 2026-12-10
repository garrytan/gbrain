# PR 11321 handoff — rotation 3 (carbon r3 FAIL)

Session rotated at a clean boundary (722M input tokens) under RULING
EMBER-11321-carbon-r3-fix. A fresh session takes PR 11321 from this branch.
Everything below is current state; the older sections of this file are history.

## Branch state

- The PR branch origin/vorflux/master-privacy-writes is at `d343871b5e`
  (= r2 fix commit `663f9ac82e` on base `5038f3c258`, plus one-line baseline-note
  commit `d343871b5e`). CI on it: 49 passed, 43 skipped, 1 running, 0 failed at
  last check; Test run 48449666014, Rust addon required 48449665757, Rust master
  preservation 48449665696 all success.
- This handoff branch adds, on top of `d343871b5e`: the local `--no-ff` merge
  `50bb763292` of master `dfb7117222` (PR 11227) — auto-merged, ZERO conflicts;
  both sides re-verified (segmented.ts keeps master part 5 AND the MUST 1
  walk-back) — then this handoff commit.
- NOTHING else is pushed. The next push (the single push of the local merge plus
  any carbon fixes) waits for the next carbon verdict, relayed by Ember.

## Carbon round 3 findings — VERBATIM (attached file pr11321-carbon-r3, session 5e0c4dc7, msg 10853175)

Gemini carbon round 3 on PR 11321 (session 5e0c4dc7, msg 10853175, ~6:08 PM PST Dec 9). Reviewed range 5038f3c258..d343871b5e plus merge 5038f3c258.

FAIL (R2 MUST 3, R2 MUST 4, R2 MUST 6 NOT CLOSED; NEW MUST A [b] in src/core/ops/persistence.ts:219-233; NEW MUST B [a] in src/core/persistence/page-visibility.ts:140-159)

R2 MUST 1 (redactHiddenCitationDiff removed bullet & mid-block leaks): CLOSED (for revoked reader; introduced NEW MUST A below). src/core/ops/persistence.ts:172-194,219-233 strips diff markers via content before citationBlocks and blanks stale mid-block hunks. Fail-first: reverting ops/persistence.ts to 5038f3c258 fails "a receipt never leaks revoked citation bytes removed or quoted mid-block (MUST 1)" on both PGLite and Postgres.

R2 MUST 2 (citationGuardApplies floorless owner bypass): CLOSED. src/core/persistence/page-edit.ts:471-479,1575,1682,1688 deletes citationGuardApplies so the per-citation read-policy check runs for the remote owner too (memory/members/reader-example, notes/reader-only when opt-in is off, and needs_rederive stay hidden), exempting storedOwnerSpeaksForItself only from the 512-source cap. Fail-first: restoring the floorless-owner skip fails "the citation guard covers pages the owner's own reads refuse (MUST 2)" on both PGLite and Postgres.

R2 MUST 3 (TIMELINE_LINE_CUT_RE + carryStep cut offsets): NOT CLOSED [a]. src/core/timeline-citations.ts:30-40 and src/core/persistence/page-edit.ts:1609-1627 close the 7 listed R2 cut offsets (fail-first: reverting fails test/timeline-line-shape.test.ts and "a segmented scan classifies a cut citation line..." on PGLite and Postgres), but TIMELINE_LINE_SEP_RE_CN (timeline-citations.ts:40, /日(?:\*\*)?\s*[|\-–—]*[ \t]*$/) requires literal 日 while TIMELINE_LINE_RE_CN (:19) makes 日? optional. Live repro (PGLite + Postgres): segmented page with ' '.repeat(4080) + '- **2024年1月2** | notes/cited-private — CN_NO_RI_CANARY | notes/public — ok ' + 'x'.repeat(300_000) is admitted by TIMELINE_LINE_RE_CN, cuts at char 4096 right after the first | with atSeparator === false, jumps to the summary's |, and gives unlisted member-example an old_text guessing oracle (CN_WRONG_GUESS -> edit_no_match, CN_NO_RI_CANARY -> committed).

R2 MUST 4 (resolveCitationTarget link shapes): NOT CLOSED [a]. src/core/link-extraction.ts:81,105,115,124,133,142,151,160,169 and src/core/persistence/page-edit.ts:338-365 close the 9 listed shapes (fail-first: reverting fails "a citation's target like a link..." on PGLite and Postgres), but matches(name) at page-edit.ts:346-349 runs case-sensitive slug=$2 OR slug LIKE '%/' || $2 with LIMIT 8, while extractBodyLinks (link-extraction.ts:1050) passes the un-lowercased basename of ref.slug: (1) teams/eng/parent-rel-case citing [Rel](notes/Rel-Case-Only.md) (targeting private teams/eng/notes/rel-case-only, with no root notes/rel-case-only) queries $2 = 'Rel-Case-Only', gets [], falls back to missing notes/rel-case-only, and commits on old_text: 'MIXED_REL_FILENAME_CANARY'; (2) 9 public pub-0..8/lim-target pages crowd private teams/eng/notes/lim-target past LIMIT 8, committing on old_text: 'LIMIT8_REL_CANARY' for [Rel](notes/lim-target.md). Both reproduced on PGLite and Postgres.

R2 MUST 5 (Brain Owner byte-identity vs master on append_page, receipts, floored edit_page): CLOSED (for direct owner; introduced NEW MUST B below). src/core/persistence/page-visibility.ts:140-159 and src/core/persistence/page-edit.ts:438,448 restore Brain Owner visibility: 'private' and access.owner_reads_restricted='1' widenings ALS-free across append_page, get_write_request, and trust.read_policy='filter' edit_page. Fail-first: reverting to writerReadPolicySql + resolveExcludePrivatePages fails "the owner's appends, receipts and floored edits stay master's bytes (MUST 5)" on both PGLite and Postgres.

R2 MUST 6 (Fail-first tests for all 3 other MUST 4 call sites): NOT CLOSED [c]. test/carbon-fixbatch.test.ts:461-505 covers page-edit.ts:1560 (assertSegmentedCitationsReadable) and page-edit.ts:401 (assertEditCitationsStillReadable) — reverting either alone fails on PGLite and Postgres — but reverting src/core/ops/persistence.ts:151 (resolveCitationTarget(...) -> Promise.resolve(source)) leaves all 20 tests in test/carbon-fixbatch.test.ts passing (rc=0, PGLite + Postgres). Part (c) (:494) edits 'Intro line' inside byte_start: 0..5000 while the [[notes/cited-private.md]] bullet sits at the +1 MiB tail, so outcome.diff never contains LINKSHAPE_ADMIT_CANARY even unredacted.

NEW MUST A [b] (midBlockHunks blanks stale owner/reader diffs on plain indented markdown): OPEN. src/core/ops/persistence.ts:219-233: midBlockHunks(diff) flags any hunk containing an indented line (/^\s+\S/ — nested list items, code blocks, readable continuations) with no timeline bullet above it in that hunk, and :233 (if (stale && !diffHidden && (hiddenLines.size > 0 || midBlockHunks(diff))) return blankContent(diff)) runs for every remote caller, Brain Owner and allowed readers included. Live repro (PGLite + Postgres): owner-example edits "  - Nails ->   - Screws" on citation-free notes/plain-indented, then edits "# Shopping List -> # Weekend List", then calls get_write_request on edit 1: master 8556fe5801 (and 1754c32f12) returns the real diff; d343871b5e blanks every line to [hidden].

NEW MUST B [a] (writerReadPolicyForReads widens on_behalf_of audiences beyond get_page): OPEN. src/core/persistence/page-visibility.ts:142-158: (1) const flat = identities.flat() with identity: flat, audienceIdentities: [] turns multi-principal on_behalf_of intersection (accessAllowedForAllSql, access/caller.ts:336-338) into a union; (2) privateReadableSources is granted unconditionally instead of singleMemberAudience only (access/caller.ts:340-341); (3) labelledOnly calls labelledOnlyFor(engine, identities) instead of writerLabelledOnly (page-visibility.ts:126,182; access/caller.ts:346), dropping the bound credential's own labelled_only restriction. Live repros on PGLite + Postgres where get_page refuses page_not_found on all three (and (1) & (3) refused edit_no_match at 1754c32f12): on_behalf_of: ['reader-example', 'member-example'] commits on AUDIENCE_UNION_SECRET_CANARY; granted_sources token with on_behalf_of: ['guest'] commits on GUEST_PRIVATE_GRANT_CANARY; labelled_only token with on_behalf_of: ['member-example'] commits on LABELLED_BOUND_BYPASS_CANARY.

Raw-SQL baseline +1 (scripts/engine-raw-sql-baseline.tsv:894, page-edit.ts 4 -> 5): JUSTIFIED (fix note wording). src/core/persistence/page-edit.ts has 5 executeRaw sites (:347, :357, :444, :448, :463; check:engine-raw-sql-ratchet passes). The +1 comes from resolveCitationTarget's matches read (:347) backing extractBodyLinks' SlugResolver, for which no typed BrainEngine method exists (note: the TSV rationale string mis-attributes the 5th read to reading the writer's identity set).

Master-merge 5038f3c258 (8556fe5801 + e36cf723f5 via b2e4f2394c): PASS. src/core/page-window/segmented.ts keeps every master e36cf723f5 change (requireLegacyPart5Sql, PageViewDigest, readPageViewDigest, writePageViewDigest, and their markdownDigest/readViewLines callers) and keeps the PR's tailDigest -> segmentedRegionTail privacy guard; 5038f3c258^{tree} == git merge-tree --write-tree b2e4f2394c 8556fe5801 (8ba865de209976ac40bf3a74c34f46b7855c89b3); bun scripts/check-master-preserved.ts --no-fetch --head d343871b5e against 8556fe5801 passes (0/18).

## What the next session must fix (summary of the open items)

1. R2 MUST 3 residual: TIMELINE_LINE_SEP_RE_CN requires a literal 日 but
   TIMELINE_LINE_RE_CN makes 日 optional — a CN date cut before 日 (e.g.
   '**2024年1月2** | ...') is admitted by the full-line regex but never
   atSeparator, so carryStep jumps to the NEXT pipe (the summary's) and seeds the
   wrong source. Fix: SEP_RE_CN must admit a date complete through 月 (day
   optional), mirroring 日? in the full-line regex. Repro shapes are in the
   verbatim findings above; add them to the MUST 3 test + shape test.
2. R2 MUST 4 residual: resolveCitationTarget's `matches` SQL is case-sensitive
   and LIMIT 8-capped while extractBodyLinks passes the raw (un-lowercased)
   basename. Fix: lower-case the name in matches() (slug values are stored in
   normalizeSlug form, so compare lower(name)), and make the existence probing
   robust to crowding (raise/replace the LIMIT, or resolve candidates by exact
   slug equality against the page-relative candidates rather than a basename
   LIKE scan). Both repros above must go red-to-green on both engines.
3. R2 MUST 6 residual: part (c) never puts the canary in the receipt diff (the
   edit window 0..5000 is at the head; the citation bullet is at the +1MiB
   tail). Rework part (c) so the committed edit's diff actually quotes the
   citation (e.g. edit within the tail's byte window, or an inline parent
   page), then prove reverting persistence.ts:151 alone turns it red.
4. NEW MUST A: midBlockHunks over-blanks — any stale hunk with an indented
   line and no bullet blanks for EVERY remote caller, owner included, even on
   citation-free pages. The PR's own principle is "blank a diff only for a
   caller who cannot read a cited page". Design discriminators to consider:
   the diff-line role (a pure context indented line vs a -/+ modified
   indented line), gating on a hidden-citation signal existing somewhere
   (diff-named citation, or the cited page revoked for THIS reader), or
   reading the receipt's base-version body. MUST 1 repro 2 (leak must blank)
   and the MUST A repro (owner, citation-free, must serve master bytes) must
   both hold — the two repros are the regression pair.
5. NEW MUST B: writerReadPolicyForReads must mirror remoteCallerAccess's
   on_behalf_of semantics — intersection not union (accessAllowedForAllSql over
   audienceIdentities, not identity: flat), privateReadableSources only for a
   single-member audience, and labelledOnly via writerLabelledOnly (not
   labelledOnlyFor). The three repros above are the acceptance tests.
6. After the fixes: full red-to-green + isolated reverts on both engines, then
   the EMBER-11321-merged-guards set (below), PR body updates, then the ONE
   push (local merge + fixes) after Ember relays the next carbon verdict.

## EMBER-11321-merged-guards rules (run on the merged head before any push)

1. Master's new guard tests from PR 11227: test/remote-read-floor.test.ts,
   test/hybrid-arm-rethrow.test.ts, test/eval-contradictions/no-valid-until-write.test.ts,
   test/scripts/rust-ci-evidence.test.ts. [DONE on 50bb763292: 31 pass, 0 fail]
2. All Rust-arm lanes (GBRAIN_TEST_RUST_ARM=1) with a freshly built addon;
   shadow_seed now needs a fingerprint context. [Addon BUILT on 50bb763292:
   `bun run rust:build` rc=0, 78,634,760 bytes at
   rust/target/addon/gbrain_engine.linux-x64-glibc.node. LANES NOT YET RUN —
   the rotation arrived first. Run e.g.
   `GBRAIN_TEST_RUST_ARM=1 bun test test/engine-parity/` and the part5/
   shadow suites that gate on the arm.]
3. bun run verify, the boundary test, cargo fmt --check, clippy -D warnings.
   [verify was run green on d343871b5e (111 pass, 0 fail, 1 intentional
   skip) but NOT yet re-run on 50bb763292; typecheck clean and
   check:regen-all fresh WERE run on 50bb763292. Boundary test, fmt and
   clippy NOT yet run.]
4. Record the early-push confession in the PR's Agent notes (PR body edit,
   not a code commit). [NOT YET DONE — see confession below.]

## Early-push confession (put in the PR Agent notes, verbatim or close)

"While parking a rotation handoff, a chained push command also pushed the PR
branch early: `663f9ac82e` (the six carbon round-2 fixes) and `d343871b5e`
(a one-line raw-sql baseline-note fix) went up before the full local check
set had re-run, violating the push-once-after-checks rule. The pushes were
not undone (an un-push needs a force push, which the standing rules forbid).
Every check was then completed on the exact pushed heads and all pass; CI on
`d343871b5e` is green."

Also still missing from the PR body: the carbon-r2 What changed/Testing
sections (the body still describes round 1). The ratchet numbers to cite:
page-edit.ts 1738 lines (+454 vs master, 238 over the 1500 new-file cap),
src net +899 vs master.

## Local test results on 50bb763292 (what actually ran)

- The four PR 11227 guard tests: 31 pass, 0 fail (36.67s).
- The 8 PR privacy suites (both engines, DATABASE_URL set): 117 pass, 0 fail
  (960 expect calls, 869s) — append-revocation-queue, carbon-fixbatch,
  edit-hidden-citations, hidden-citation-links-and-floors,
  hidden-citation-segmented-and-caps, stale-member-rebind-writes,
  write-authority-revocation, timeline-line-shape.
- Standalone full typecheck: clean (rc=0). check:regen-all: all 25 artifacts
  fresh. no-undo (check-master-preserved.ts, HEAD vs origin/master): PASS
  0/19. #11305 hand check: only docs/protocol/MEMORY_VERBS_v1.md and the
  PR's own regenerated plugins/gbrain-context-engine/index.js differ; the
  three named files match master.
- Affected cargo tests (facts:: snapshot:: seed:: access_flag:: site_reads::,
  the modules PR 11227 touched): 583 pass, 0 fail (41.5s).
- bun run verify: green on d343871b5e; NOT re-run on 50bb763292 yet.
- Rust addon: built fresh (rc=0). Rust-arm lanes NOT yet run.

## Red-to-green table for carbon r2 MUST 1-6 (as of d343871b5e)

Red on the pre-fix base `5038f3c258`, green on the fix head, both engines
(12/12 red at base, 0 fail at head); isolated revert checks as noted:

| MUST | Red at base (pglite/postgres) | Green at fix head | Isolated revert check |
|---|---|---|---|
| 1 receipt diff leaks | fail / fail | pass | reverting persistence.ts alone → only MUST 1 red |
| 2 owner guard scope | fail / fail | pass | shares the MUST 5 predicate (one shared helper) |
| 3 cut-line prefixes | fail / fail | pass | reverting the regexes alone → cut-line test red |
| 4 link shapes (9) | fail / fail | pass | reverting link-extraction.ts alone → link-shapes red, MUST 6 green |
| 5 owner read-policy widenings | fail / fail | pass | reverting writerCannotRead's policy → MUST 2+5 red (shared helper) |
| 6 guard test coverage (3 call sites) | fail / fail | pass | reverting the call sites' resolver → MUST 6 + link-shapes red |

Carbon r3 confirms 1, 2, 5 CLOSED; 3, 4, 6 NOT CLOSED (residuals above);
new MUST A and MUST B OPEN.

## Sizes and ratchets (current)

- src net vs master: +994 / -95 = **+899** (under the ~950 DECISION line by 51).
- page-edit.ts: **1738 lines, +454 vs master, 238 over the 1500 new-file cap**;
  ratchet row at scripts/module-size-limits.tsv:63 raised to 1738 with an
  itemized note covering both carbon rounds.
- engine-raw-sql-baseline.tsv:894: page-edit.ts execute_raw 4 → 5, JUSTIFIED
  per carbon, BUT the note text mis-attributes the 5th read — it is
  resolveCitationTarget's `matches` read (page-edit.ts:347), not "the r2 guard
  reads the writer's identity set". FIX THE NOTE WORDING in the next commit.

## Environment and harness rules (do not rediscover)

- bun 1.4.4 at /var/tmp/bun144/bun-linux-x64/bun — put first on PATH; the
  plugin must be regenerated under 1.4.4 if regen is ever needed.
- Postgres container (recreate after any machine restart):
  `docker run -d --name pr2-pg -p 127.0.0.1:5549:5432 -e POSTGRES_PASSWORD=x pgvector/pgvector:pg17`,
  then `CREATE DATABASE gbrain_test` and `CREATE EXTENSION vector` in it.
- Both-engine runs: `PATH=... DATABASE_URL="postgres://postgres:x@127.0.0.1:5549/gbrain_test"
  GBRAIN_TEST_ALLOW_DATABASE_URL=1 bun test <files>`. Omit DATABASE_URL for PGLite only.
- bun `-t` takes ONE regex; multiple -t flags do not OR — use `p1|p2`.
- Tests run under sync.write_through=false: a putPage-based readers change
  rides the pending-write queue and its access derivation can land LATE and
  clobber newer state — use the setReaders helper in carbon-fixbatch.test.ts
  (frontmatter jsonb_set + page_readers, `$1::text::jsonb` cast —
  JSON.stringify into ::jsonb double-encodes on Postgres).
- page_readers is derived from frontmatter on PGLite; a bare page_readers
  UPDATE is reverted. Set frontmatter too.
- The publication path for a queued segmented edit does NOT reliably reach
  assertSegmentedCitationsReadable via the consumer in tests; MUST 6(b)
  calls assertEditCitationsStillReadable directly inside engine.transaction
  on the stored row (loaded via journal getWriteRequest(engine, principal,
  requestId)).
- Rust: CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-master-privacy-writes;
  `bun run rust:build` then `GBRAIN_TEST_RUST_ARM=1 bun test test/engine-parity/`.
- The verify typecheck step times out when the shared tsbuildinfo is stale —
  run one standalone full tsc first, then verify.
- Never force-push, never rebase, never merge (only the ordered --no-ff
  master merges); the PR branch push waits for Ember's relayed verdict.
