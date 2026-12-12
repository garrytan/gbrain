# Parts 8 and 9 handoff (Rust engine), Dec 12 2026

TL;DR: part 8 has cuts 8.1, 8.3, 8.6, 8.7 plus the four must-fix items merged and is green on all local gates at
`83ca6afa98`. Cuts 8.2, 8.4 and 8.5 are not started. Part 9 (9.1-9.3) is on its own handoff branch, verify-green, but
it is cut from an old part 8 and still needs the part 8 merge. 9.4 is not started.
We learned the merges themselves are cheap; the guard ratchets after each merge are the real cost.
You should merge 7b `b66c0c5c9b` and master `a9979b4a8d` (or newer) into part 8 first, then do 8.2, 8.4, 8.5.

## Branches and heads (all pushed fast-forward, nothing force-pushed)

| Branch | Head | State |
|---|---|---|
| `vorflux/part8` | `83ca6afa986a33614beae6e99e20e3b2c9341f85` | integration branch; local gates all 0 |
| `vorflux/part9-handoff` | `36fedde229` | 9.1-9.3, cut from part 8 at `daa3d33ceb`; verify green; NOT merged with current part 8 |
| `vorflux/part89-handoff` | this branch, on top of part 8 `83ca6afa98` | adds only `HANDOFF-p89.md` and `handoff-p89/` |
| `vorflux/part8-handoff` | `c81bd3376f` | pre-existing from the previous owner; not touched by me |
| `vorflux/part9` | not pushed | create it as a child of part 8 after merging `part9-handoff` into a part 8 child |

Local-only worker branches (all merged into part 8, nothing unique left): `vorflux/part8-w81`, `-w83`, `-wc25`,
`-wslot`, `-wbp`, `-w86`, `-w87`. The machine they live on goes away with this session.

## Base gaps (must close before any PR)

- Master: part 8 merged `60bcf1e389`. Current `origin/master` is `58c3720a4b`; Ember named `a9979b4a8d` as the floor.
  Part 8 is 4 commits behind master. Take it with one plain 2-parent merge.
- 7b: part 8 merged 7b `a9042194ab`, then `54bf293888` (area 7.6). 7b `40fdf27e53` (area 7.1a) is NOT in part 8
  (11 commits). Current 7b head is `b66c0c5c9b` (has 7.1a, 7.2, 7.4 follow-ups, readFenceHoldFiles,
  readFenceOriginGone, readRowTrustTier, readLegacyClaimFingerprints). Merge it before 8.2/8.4/8.5.
- After each merge expect these guards to need work: rule409 surface-absence allow-lists, canonical-writers.tsv,
  `_classification.json` / sql-text goldens, raw-SQL and silent-catch baselines (`--prune` only lowers),
  page-body-readers rows (move rows with moved statements, net 0), store-boundary doc totals
  (`docs/designs/RUST_STORE_CRATE_BOUNDARIES.md`, recompute from `node rust/scripts/check-store-boundaries.mjs --edges`).

## Per cut

| Cut | State | Merge commit | Notes |
|---|---|---|---|
| 8.1 derived generations | done | `9ac6949137` | fence.ts no_proof recheck + hold-file read still raw SQL (open item 3) |
| 8.2 search, slot history | not started | - | slot-ends must-fix done (`a1a1dd0852`); slotWindows open (item 1) |
| 8.3 managed sync, sources | done | `27004d3d4d` | populated listOwnedContentRows = pinned typed refusal (ruling B1, named loss) |
| 8.4 sync/topology part 2 | not started | - | must serve listFiles; files-ops-sites must show 10 equal |
| 8.5 trust, beliefs, decide, withdrawals | not started | - | privacy must-fix lives here (name it in READY; same-day owner review) |
| 8.6 takes reads, proposals | done | `48222990e3` | Rust tally 4 compared / 6 refused (stops in readPageIndexingState, journal probe) |
| 8.7 shared skills, group publish | done | `d3c6d7c7c0` | members served; join/sync/leave/put_skill still stop on Rust (policy.ts, publication.ts raw SQL = 5.1h) |
| 9.1 engine swap | ported | part9-handoff | swap SQL moved to engine-sql/engine-swap.ts, graduation-fence.ts, failback-copy.ts |
| 9.2 shadow writes | ported | part9-handoff | donor write bar, fresh-gap criterion 1, sample rate NOT ported (rules) |
| 9.3 owner IPC, serve, CLI members | ported | part9-handoff | 15 carried 5/6 members; parity pins on all carried files |
| 9.4 remaining callers, census, docs | not started | - | doctor people-promotions must-fix lives here |

Other part 8 commits: init --rust `cd319d85db` (with CI row `init-rust`), doctor callers `ab4ec24395`,
belief purge `daa3d33ceb`, file-list order `0f53c9e099`, contacts marker `7d79e1c972`, guard fixes
`3a30957911..5619abfffe`, RLS/gauge cases moved out of SQL_CASES `18f81db73f`, collation audit `30d9b8e8fd` and
`33fccf83d3`, page-body row move `83ca6afa98`.

## Must-fix items

1. 8.2 `src/core/search/slot-history.ts:1310` `if (lacksRawSql(engine)) return new Map();` in slotWindows: same bug
   class as slot-ends; fix test-first (red, green, revert-red) like `a1a1dd0852`.
2. 8.5 privacy must-fix: name it in READY; needs the owner's same-day review.
3. 8.1 leftover `src/core/generations/fence.ts:118` (no_proof recheck) and `:185`/`:231` (hold rows, hold files):
   convert to readFenceOriginGone / readFenceHoldFiles after the 7b `b66c0c5c9b` merge, test-first (ruling dec-1 C).
4. 9.4 doctor people-promotions failure: test-first; option (a) typed Rust receipts read
   (`rust/crates/gbrain-store/src/.../people_promotions.rs`; members classed persistence_journal in members/doctor.ts).
5. Belief purge: readLegacyClaimFingerprints still refuses on Rust; 7b `b66c0c5c9b` now carries it - wire it.
6. Plugin fixes `313c718d2d`, `541ecd0a38`: cherry-pick -x when the ranking reads (listExactIdentityCandidates,
   rankEntities, readRankCoverage) land in part 8 (ruling B1 of carry-1).
7. Doctor callers left: countPages and other fetchSource sites in `src/commands/doctor/sources.ts`; listRelations
   and schemaVersion in the graduation inventory check. listCatalogForeignKeys keeps its named refusal until Dec 21.

## Open, not must-fix

- 8.3: key-files docs not ported; full 8.3 unit set not re-run as one sweep; members ported with no caller:
  listManagedSyncFailureKeys, readRenameIdentityRows, readLiveIdentityHolders.
- 8.6: donor `engine-sql/takes.ts` order changes held (since_date collation, searchTakes tie-break, empty source
  list) - each would change output, so DECISION before use. Dropped donor tests need 8.5 members
  (page-purge-stores) or the 7b file `src/core/persistence/purge-path-members.ts`.
- 8.7: 5.1h members readSharedSkillPackRow, readSharedSkillPolicyRow, writeSharedSkillPolicy,
  writeSharedSkillRevision are needed before shared-skill ops run end to end on Rust.
- Collation audit kept an `id` tie-break master lacks in two file_list orders and the orphan list (ties only);
  listQualifiedSymbolNames now has an ORDER BY in server collation (master had none). Both noted in
  RUST_ENGINE_INTERFACES.md "Text order". Strip if Ember wants literal master text.
- tie-purge / files-ops-sites Rust cases stop on loadPurgeTarget and listFiles until 8.4 and 7b.
- Part 9 waits on: Rust put (7.6 write journal), managed_persistence on Rust, 5.1i owner-bench helper,
  `owner-ipc/forward-settings.ts` (rust-owner-notsent-rerun dropped), Rust LabelledOnly (private-reads-remote dropped).
- Part 9 adds export-golden entries for 15 carried members, error code `engine_swap_write_fenced`, 3 help lines.
- Part 9 verify needed `GBRAIN_VERIFY_TIMEOUT=400` on a loaded machine (typecheck alone is 0 errors).

## Export goldens

The 48-entry list from the previous owner session is in the original brief. Part 8 so far adds the 8.1/8.3/8.6/8.7
own members plus carried extras; 8.7 adds countSharedSkillMembers, leaveSharedSkillMember, lockSharedSkillBrainId,
listSharedSkillFollowSources, rebindSharedSkillMember beyond the list (report in READY). Final regen and diff
against the 48 entries is still to do once 8.2/8.4/8.5 land.

## Size (measured on part 8 `48222990e3` against 7b+master base `90b2248dc4`)

src+rust non-test: +7,529 / -1,756 over 213 files; tests +11,773 / -350. Own vs carried 5/6 is not split yet
(8.6 estimate: ~125 carried src lines; 8.7: ~106 carried; part 9: ~502 carried of +4,502).
8.2, 8.4 and 8.5 will push part 8 over the ~15K source cap: plan a split by capability (carry-1 A1).

## Rulings in force

- carry-1: carry exactly the 5/6 members the 8/9 callers call, each in full (member, PGLite/Postgres SQL, Rust,
  member table, 3-arm parity in CI); carried lines count in the cap, reported separately; split by capability if
  over ~15K; never drop a conversion; check the 7b head before each carry. B1: cherry-pick -x the two plugin fixes.
- carry-2: 7b builds readForecastPredictions, readPredictionLedgerEvents, readLatestTakeGrades, the 3 dream-journal
  adapters and the 10 7.x members; do not carry them.
- carry-3: listActivationSuppressedPageIds and listFlaggedPages are 8.5's own; 7b head scaffold `1b801f80ef`.
- carry-4: 7b carries listSourceIncarnations; do not build findActiveSingleFact; 8.5 owns expireSupersededFact
  only if its own callers need it.
- dec-1: A1 keep master's Postgres order, drop COLLATE hunks, list reordering lists in "Text order", no notice;
  B1 typed refusal pinned by name for populated listOwnedContentRows; C (not C1) keep fence raw SQL until 7b
  merge; EO8 take 7b's `_part7bSql` row.
- Local deviations: 8.6 merge folded `engine-sql/part8-86-facades.ts` into `part8-facades.ts` (one list);
  readFirstSourceId restored to master's order after the 8.3 port had added COLLATE; the collation audit
  restored master ORDER BY text in 8 sites (see `33fccf83d3`).

## Machine notes and scripts (in `handoff-p89/`)

- `scripts/run-sweep.sh <worktree> <addon> <pgurl> <listfile> <outdir>`: per-file test run on the Rust arm with a
  Postgres URL; writes `summary.tsv` (file, rc, pass, fail).
- `scripts/gates.sh <worktree> <outdir>`: master-preserved, module/function size, raw-SQL ratchet,
  rust-ci-evidence, store boundary (+ tests), postgres-lanes, verify (timeout 400).
- `scripts/m86.sh`, `m87.sh`: the post-merge regen, coverage, goldens, sql-text, plugin, typecheck, rust build,
  fmt, clippy sequence used after each cut merge (edit paths).
- `scripts/port-list.py`, `port-files.py`: per-file 3-way port (ours=worktree, base=donor base, theirs=donor head).
- `data/`: manifest, cuts.json (files/hubs per cut), member-cut.tsv, callers.json, carry-assign.json, deps.json,
  own8/own9 file lists, the dependency measure, and the worker brief CONTEXT.md.
- `evidence/`: gates and sweeps after the 8.6/8.7 merges, verify at `83ca6afa98`, part 9 dropped donor tests.
  Note: `gates-part8-48222990e3.tsv` shows verify 1 (stale rows); `83ca6afa98` fixed it, see `verify-*.txt`.
- Setup used: pgvector pg16 containers on 5441-5446 (en_US.utf8, database gbrain_test); build with
  `CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build`; serialize tsc and cargo
  with flock; typecheck with `NODE_OPTIONS=--max-old-space-size=12288`.

## Next steps, in order

1. Merge master (>= `a9979b4a8d`) and 7b `b66c0c5c9b` into part 8; fix guards; gates; push.
2. Must-fix 3 and 5 (fence, legacy claim fingerprints) test-first.
3. Port 8.2 (with must-fix 1), 8.4, 8.5 (with must-fix 2); split part 8 by capability if over the cap.
4. Merge part 8 into a part 9 child, then `vorflux/part9-handoff`; finish 9.4 (must-fix 4); push `vorflux/part9`.
5. READY per part; no PR until Ember frees a slot.
