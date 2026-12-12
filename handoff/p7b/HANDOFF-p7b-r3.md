# Part 7b handoff r3 (rotation after four context compactions)

TL;DR: Every Astra must-fix (F01-F05, F10, F13) and both Part 8 items (P8-G4-7, P8-G4-10) now have a fix commit with red, green and revert-red evidence. The fixes live on two pushed branches: vorflux/part7b-astra-a at 1bd6ab6112 and vorflux/part7b-astra-b at 786040bfc5. They are NOT merged into vorflux/part7b yet. No final-head gate has run. READY needs: the two `--no-ff` merges, a plain merge of origin/master (now 6eb120f7b97c), every gate at the final head, and fix-or-list lines for F07, F08, F11, F12, F15 and F16.

We learned that the Rust held-home preview was broken at the base (the adapter sent the day count as text, native wanted i64), and that check-master-preserved does not catch a line-level revert such as F02. You should merge the two branches next, then run the full gate set once at the final head.

## 1. Heads

| Ref | SHA | State |
|---|---|---|
| origin/vorflux/part7b | 376a6d39952e | unchanged since r2; every gate green there (see r2 section 2) |
| origin/vorflux/part7b-astra-a | 1bd6ab6112 | Rust store side, all fixes verified, pushed |
| origin/vorflux/part7b-astra-b | 786040bfc5 | TS and test side, all fixes verified, pushed |
| origin/master | 6eb120f7b97c | moved after r2 (r2 merged b1ec662196); the brief asks for e59f336b92e6 or later |

## 2. Fix commits and evidence (counts are pass/fail)

### astra-b (on top of 9145ff45d90)
| SHA | Item | Evidence |
|---|---|---|
| f1b1f76775 | F02 = P8-G2-1: listUnfencedFactRows has master's SQL back, `ORDER BY source_id COLLATE "C", entity_slug COLLATE "C", id` | master-SQL pin: red 17/2, green 19/0, revert-red 17/2, green2 19/0. 72-b parity case (people/z vs people/ä on en_US Postgres): red 0/1, green 1/0, revert-red 0/1, green2 1/0 |
| 702732ad4c | F13: strict test/helpers/parity-rejections.ts (code and class must both match), its unit test, and the 72-a, 72-b and 76 helpers moved to it. Adapter fixes it found: readRowTrustTier throws on an unknown table; part7b-76 refuses upsertTakeHorizon by a typed refusal and maps a bad receipt uuid to 22P02 | unit: 2/6, 8/0, 2/6, 8/0. 72-a readRowTrustTier: 1/1, 2/0, 1/1, 2/0. 76 (3 arms): 4/2, 6/0, 4/2, 6/0 |
| 35d8107bf5 | P8-G4-7: 74-a2 checks full fingerprints against master's reference values (captured on a clean Postgres DB), with a variant and controls for an upper-cased fingerprint and fp_v1 | the old test passed a broken adapter (12 pass). red 8/5, green 12/0, revert-red 8/5, green2 12/0 |
| ec09611e26 | P8-G4-10: the 74-b label-fact ordering case checks byte order; the Postgres arm takes the server's `ORDER BY` over unnest as the oracle | the old ordering case passed on the broken adapter (probe 12/1; the one failure was a different case). red 11/2, green 13/0, revert-red 11/2, green2 13/0 (3 arms) |
| 786040bfc5 | F14: the same-statement helper for master-SQL pins is a tokenizer. It collapses layout whitespace only outside quotes and keeps bound values byte for byte | new unit test: red 2/6, green 8/0, revert-red 2/6, green2 8/0. All 5 master-SQL pin files: 88/0 |

- F10 and F06: the code came in 9145ff45d90 (from the cancelled worker) and is now verified, 3 arms on a fresh DB, with only the fix reverted:
  - F10 (a calendar-impossible date fails with 22008): 74-a2 11/1, 12/0, 11/1, 12/0; 76 5/1, 6/0, 5/1, 6/0.
  - F06 (source_path trims U+0020 only): 72-a 28/1, 29/0, 28/1, 29/0.
- Full-file 3-arm parity on astra-b (rc 0, 0 refusals, 0 divergences): 72-a 29, 72-b 24, 76 6, 74-a2 12, 74-b 13.

### astra-a (on top of 808d056e829)
| SHA | Item | Evidence |
|---|---|---|
| 59d06d6ca5 | F03: the conversation backlog drops a cron page only for the openclaw harness, as the SQL's three-valued logic does | native: red 0/1 (one-test filter), green 4/0, revert-red 3/1 (full filter), green2 4/0. 71a parity below |
| 7ac5801283 | F01 (checked_add on the restored row number, 22003) and F09 (a negative retained-body limit fails with 2201W before the page check), plus rustfmt | native `--test repair_part7b_74_d`: red both 8/2, green 10/0, revert-red F01 only 9/1, revert-red F09 only 9/1, green2 10/0, release build 10/0. 74-d parity below |
| fadb53eb87 | F05: the held-home preview reads its day count as Postgres reads `'<n> days'::interval`. Fractions move the cutoff; bad text fails 22007 or 22015; a cutoff outside the timestamp range fails 22008 | native `held_home`: red 0/2, green 2/0, revert-red 0/2, green2 2/0 (+3 unit tests). 72-b parity (old addon vs new addon): red 22/3, green 24/0, revert-red 22/3, green2 24/0 |
| 1bd6ab6112 | F04: one native call (readReadableEntityPages) finds live pages by slug and applies the read scope in one snapshot | native `readable_entity_pages` (a snapshot hook commits a replacement between snapshots): red 1/1, green 2/0, revert-red 1/1, green2 2/0 |

- Parity red for F03, F01 and F09 (old addon from 376a vs new addon, 3 arms): 71a red 14/1, green 15/0, revert-red 14/1, green2 15/0; 74-d red 8/2, green 10/0, revert-red 8/2, green2 10/0. Note: the addon-level red reverts all astra-a native fixes together; the native cycles above revert one fix at a time.
- 3-arm parity on astra-a with a fresh addon (rc 0, 0 refusals, 0 divergences): 71a 15, 72-b 24, 74-d 10, 71b 35.

## 3. Still open (in order)
1. Merge into vorflux/part7b: `git merge --no-ff origin/vorflux/part7b-astra-a`, then the same for astra-b.
   - Expect a conflict in src/core/rust-engine/store-members/part7b-72.ts: astra-a removed heldDaysText and its helpers; astra-b changed readRowTrustTier. Keep both sides.
   - Both branches add a case to test/engine-parity/part7b-72-b.test.ts. Keep both. Expect 72-b = 25 cases.
2. Plain-merge origin/master (6eb120f7b97c or later).
3. Run every gate at the final head: `bun run verify`; the cheap tier (engine-sql-dynamic, engine-sql-brands, test-isolation, newlines, EO8, regen-all, store-boundaries, Postgres lanes, engine-raw-sql-ratchet, page-body readers); check-master-preserved; cargo fmt, clippy, workspace tests and boundaries; parity with a fresh addon on all three arms. Run cargo clean after.
   - r2 baselines: PGLite 229, Postgres 229, Rust 228 + 1 pinned refusal; cargo 3592/0/24; source +8502 -2048 vs master. New cases since: 71a +1, 72-b +2, 74-d +2, 74-a2 +1, 74-b +0, 76 +0, 72-a +1.
4. Should-fix fix-or-list (none started):
   - F07: restoreUnwithdrawnFact coerces superseded_by and consolidated_into with `Number(...)`; native reads them as Option<f64>. Cheap if bigint text is carried end to end; else list it (ids above 2^53 only).
   - F08: catch sites that swallow a capability refusal (agent-session-facts.ts:327, captured-facts.ts:257 and :285, redacted-facts.ts:222, link-relationships.ts:317-328). Cheap: rethrow through rethrowCapabilityRefusal. Needs a test per site.
   - F11 list: validator domains, a cross-adapter change outside 7b scope.
   - F12 list: needs a native multi-holder read.
   - F15 list: test-seam restoration only.
   - F16 list: observer boundary, outside 7b scope.
5. READY report (format in the brief), with section 4 below as the agent notes.

## 4. Agent notes (r2 section 5 still holds; add these)
- F05 decision: native raises the day-count errors at row time, only once a held row is found, because the SQL evaluates the cast per row. With zero held rows every bad text answers []. PG16 and PGLite both confirmed this.
- F05 version note: a day count of -2147483648 fails with 22008 on both, but PGLite (PostgreSQL 17.5) says "interval out of range" and PG16 says "timestamp out of range". The parity case checks the code only for 22008.
- F05 root cause: at the base, the adapter sent days as text and native expected i64, so listHeldHomeRows always failed on the Rust arm. The old parity case did not run that member with a held row on Rust.
- Postgres also accepts "5.", ".5", "+5" and " 5" as day counts. String(number) never makes them, so native does not accept them and no test covers them.
- check-master-preserved checks file and function presence, not lines. It did not catch F02 (master's ORDER BY dropped). Pin tests caught it.
- F13 found two adapter defects that the loose helpers hid (readRowTrustTier on an unknown table, upsertTakeHorizon refusal). Both are fixed in 702732ad4c.
- P8-G4-7 and P8-G4-10: the old tests passed on broken behaviour; the probes in section 2 show it.

## 5. Environment (this machine; recreate elsewhere)
- Worktrees: /code/p7b/main (vorflux/part7b), /code/p7b/a (astra-a), /code/p7b/b (astra-b). rust/target in each is a symlink to /var/tmp/p7b/target-{main,a,b}.
- Postgres 16.14 at /var/tmp/p7b/pg, port 55434, user postgres, en_US.UTF-8. DBs p7b_a, p7b_b, p7b_main, p7b_b2-4; p7b_fpref has no extensions (fingerprint references).
- /var/tmp/p7b/parity.sh `<worktree> <db> <addon-worktree> <label> <files...>` runs 3-arm parity and prints the `[rust arm]` line.
- Hard rules unchanged: no PR, never merge to master, no force-push, rebase, amend, reset or stash, no loosened tests, never edit a check script.
