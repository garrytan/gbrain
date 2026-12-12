# Round 19 handoff: multi-user Rust Unit B (`--as` read visibility to zero OPEN, round 5 findings)

TL;DR. We learned that a `--as` preview runs with `ctx.remote === false` but `applyRemoteReadPolicy: true`, and that a
read made inside a remote-marked operation can be refused on a served brain even when the same read works on PGLite.
You should ask the read policy (never the transport flag) for every read decision, and run each new read on both
served routes before you call it done.

## State
- Base: `vorflux/mu-unitB` at 060865e1b3 (round 18 head). Head: **9feab09a97**, pushed fast-forward to
  `vorflux/mu-unitB` from the linear work branch `vorflux/mu-r19` (155 commits, 0 merges, no rebase, no force push,
  no PR).
- Not touched: trunk `rust-engine/multiuser` and `vorflux/multiuser-trunk7-backup` (both 52cfac9222).
- No /autoplan and no /ship: an internal fix round under the brief (ruling EMBER-mu-r18-split-1, tag EMBER-mu-r19).
- Rulings applied: EMBER-mu-r19-ceiling-1, EMBER-astra63-mu-1 (M01-M19), EMBER-mu-r19-neon5-1,
  EMBER-mu-r19-carbon5-1, EMBER-mu-r19-disk-1.
- READ-VISIBILITY-OPEN at head: **0** (was 114 sites / 116 rows at 060865e1b3).

## What changed for a user
An operator's local `--as <member>` preview now reads what the member's own key reads on every remaining read path:
the source ladder and reader admission, known names, write receipts, page-not-found replies, historical-source reads,
the search read helpers, the served owner-IPC policy, shared skills and the advisor, page and memory mutation replies
(edit replies, put advisories, edit diffs, git refusals, unbound source, source fork, purge list, capacity notices,
fence replies), image inputs, takes, chronicle, links, the private gate, household, enrichment, delta (its own
`as:<member>` cursor), lean metadata, output redaction, learned decisions, memory settings, run_doctor, extract_facts
origin, the context_pack core block, held paths, list_pages tags, and about 20 small ops. A member-bound stdio server
and a remote caller with no source grant no longer pack another member's personal-source core page. Trusted local
callers, the remote owner and fully entitled callers read as before. The four behaviour changes are listed in
`inventory-r19.md` "Behaviour changes to note" (A1 `--all-sources` narrowing, open_loops `all_sources`, E2 delta
cursor, D1 `sync_brain` refused under `--as`). Round 5 robustness fixes (Astra M04-M19) make bad input and failed
transactions answer with typed errors instead of panics, silent cuts or live transactions.

## Items matrix
`matrix.md`: 66 rows, one per (item, test file). Red = test present, fix absent (at the fix's parent); green = at the
fix; revert = the fix's src/scripts hunks reversed at the fix. Parity files ran on 5 arms (pglite, pg, embedded,
served env, served config); other files ran on pglite and pg. Every row: red < green and revert == red, except:
- The A1 checkout pin (e57884dd91), E2 chat-chain pin (c6ef2d730f) and E2 collectors pin (5b8fca5c09) were added after
  their fixes; red is the revert at the fix or the pre-fix parent 6fc5121839.
- Astra M07/M10 addon test: revert-red not run (needs a second addon rebuild); red is from the base addon.
- Astra M17/M18: script and harness pins, red/green by hand as listed.

## Ratchet (`check:remote-flag-reads`, ruling EMBER-mu-r19-ceiling-1)
- Scope widened from `src/core/ops` + `src/core/verbs` to all of `src/` and `plugins/` in the scope-change commit
  S = 3491526282 (alone); S+1 = 7fae1cfa5c names S in the baseline.
- Pre-conversion at 060865e1b3 (widened scan): 1010 reads, 649 units, 328 files; ops+verbs 349.
- Head baseline: **516 rows, 749 reads, ceiling 749, ceiling-ops 184**. Classes: WRITE-TRUST 195/294, TRANSPORT
  254/379, COMMENT 67/76, OPEN 0. No GUESS, TODO or UNTRACED rows.
- Rules: no `--raise-ceiling`; `--write` only creates; `--prune` only shrinks; a ceiling rise fails unless it is in S.
- Red test 953500bc51: 6 pass / 12 fail; green at head 18 / 0; with the S script diff reversed 7 / 11.
- 15-row random sample (seed 20261219): `sample15.md`.

## Round 5 findings
De-duplicated table with red/fix SHAs in `inventory-r19.md` "Round 5 findings". Astra: 19 must-fix, 19 CONFIRMED and
fixed (M03 together with neon MUST 2 and carbon M3), 0 ALREADY-FIXED, 0 FALSE. neon: 2 MUST fixed (MUST 1a run_doctor,
1b advisor), 4 NOTEs handled. carbon: 3 M fixed. Recorded disagreement: carbon M1 checked only `--as`; neon MUST 1 also
covers the trusted local caller. Both paths are pinned. Row #283 (facts.ts:821) is corrected: now READ-VISIBILITY via
`coreAllowedSources`.

## Regressions found and fixed in this round
- neon MUST 1 (from round 18 e12d251841): a local run_doctor or advisor in one source reported every source. Tests
  6fc5121839 and b485fff06b, fixes 72420e3461 and 3770dbf05e (pglite, pg red -> green -> revert red).
- Integration type errors from combining the worker branches: ad957df3e6 (null preview member, preview context literal,
  prune result narrowing) and 335c282a0a (onboarding.ts:22, qm-memory.ts:160). tsc rc=0 after; rc=0 at 855f306f6a.
- Missing registration rows for the new tests (Postgres lanes, Rust tally pins, parity coverage, serial file):
  3e4a82300d, then the derived files regenerated in 51ba17dc53.
- Function-size growth in `connectServed` (318) and `sessionCalls` (306) from the M14/M15 fixes: b2b0697c5e trims them
  to their base length (312, 305), layout only.
- **Member context_pack on a served brain** (found by the served set at b2b0697c5e): `coreAllowedSources`
  (b08a7decfd, 16cb73beb9) read the source owners (`readSharedSourceRows`) inside the remote-marked operation, and the
  served client refuses that read, so a member-bound stdio caller's whole context_pack answered `unavailable`. Fix
  855f306f6a reads the owners outside the remote mark and the caller record, the way the dispatch preamble reads a
  floor; the rows only narrow the caller's sources and never reach the caller. Test
  `engine-parity/served-arg-reads-entity` (present at base, green there): b2b0697c5e served 1/1, config 1/1 (pglite,
  pg, embedded 2/0); 855f306f6a 2/0 on all 5 arms; revert at 855f306f6a served 1/1, config 1/1. Also green at
  855f306f6a: served-remote-g1-core-block 2/0 x5, hidden-citation-as-preview-entity-reads 3/0 x5, access-member-reads
  3/0 x5, as-preview-pack-core-sources 5/0 (pglite, pg). Review note: this is one read that leaves the remote mark
  inside an operation (precedent: `rules/correct.ts:587`, `access/open-pages.ts:173`).
- **Stale test expectations the round's own changes broke** (found by the base vs head pglite rerun; no product
  change, each a separate test-only commit with the reason):
  - `guest-notes-stamp-access` case (d) (base 7/0, 855f306f6a 6/1). Bisect: first bad 43a9b09cc6 (A1 source-scope
    ladder). The case expected `--as bob-example` to show bob's guest marks, but bob's guest grant lives on his key
    and a preview has no key, so since A1 the preview reads bob's floor, which does not hold the guest source. This is
    the intended A1 behaviour, not a leak or a loss: 839b10b463 + 9feab09a97 change the expectation to no marks and add
    a check that a key bound to bob with no source grant reads the page the same way (both succeed, neither has
    marks). Pglite only (not a Postgres-lane file): 6/1 -> 7/0. Behaviour change for a user: a `--as` preview of a
    member shows what that member's no-grant key shows, not what a granted key shows.
  - `remote-admit-dispatchers` case (d) (base 35/0, 855f306f6a 34/1). The served engine `connection.request` pin found
    one new call site, the transaction-settings call that M19 (688fe9bc58) sends to the innermost nested transaction.
    It is a txn call like the others and adds no member and no forwarding path; e8df07b1e2 lists it. 34/1 -> 35/0.
- Flake, not a regression: fact-purge-members timed out once under load (94.8 s > 60 s); alone 15/0 on both routes.

## Inventory
`inventory-r19.md` (supersedes inventory-r18.md): totals, ratchet rules, sample, pre/post totals, round 5 findings,
corrected row #283, behaviour changes, Item 12 recheck, known gaps, needs_other_owner, counts by class, was/now/why for
all 208 round 18 rows and all 114 round 18 open sites (CONVERTED 52, CONVERTED with classed reads left 40, TRANSPORT
11, WRITE-TRUST 11), and all 516 head rows.

| Class (head baseline) | Rows | Reads |
|---|---:|---:|
| WRITE-TRUST | 195 | 294 |
| TRANSPORT | 254 | 379 |
| COMMENT | 67 | 76 |
| READ-VISIBILITY-OPEN | 0 | 0 |
| Total | 516 | 749 |

## Gates
- Static gates at 51ba17dc53 (`scripts/gates.sh`), rc=0: check:regen-all, build:llms, check:remote-flag-reads,
  check:openclaw-plugin, check:remote-privacy-reads, check:chunk-visibility, check:engine-sql-ratchet (+ dynamic,
  brands), check:jsonb, check:jsonb-params, check:postgres-lanes, check:getpage-scoped-write,
  check:engine-dynamic-import, check:test-isolation (full, 7144 non-serial unit files), the ratchet test 18/0.
- At 9feab09a97 (and 855f306f6a): typecheck rc=0, check:remote-flag-reads, check:engine-dynamic-import and check:remote-privacy-reads
  rc=0; module-size and function-size failures equal those below.
- Same as base: check:page-body-readers 5 violations; check:module-size 4 FAIL (serve-http 953, hybrid 1566,
  error-registry 1712, facts 1507; base had 5, page-prepare is now 1480 < 1500); check:function-size 3 FAIL
  (publishMutation 310, connectServed 312, sessionCalls 305, all at base length); serial-files 1 fail (as at base).
- `cargo test -p gbrain-store` (final rust tree): 289 suites, 4111 pass, 0 fail, 20 ignored (r18: 4105).

## Served sets (b2b0697c5e, J=2; 342 of 342 files on each route)
- env: 9 red = the 7 base-red files (collate-persistence-b 23/1, credential-grant-writes 5/1, remote-links 8/2,
  served-remote-oauth-principal 7/2, served-remote-skills-catalog 2/1, served-remote-write-requests 13/2,
  unbound-claim 2/1) + served-arg-reads-entity (fixed by 855f306f6a) + fact-purge-members (load timeout; alone 15/0).
- config: 8 red = the same 7 base-red files + served-arg-reads-entity (fixed by 855f306f6a).
- At 855f306f6a the changed-area files were rerun on both routes (above); the full sets were not rerun at 855f306f6a.
- The 5 new parity files pass on both routes but have no `rust-served-set.tsv` row (round 20).

## Rerun
Lists: base `mu-r18/r18-rerun-files.txt` (1030 files) at 060865e1b3; head `head-rerun-files.txt` (the base list, the
round's new tests and every test that imports a changed src file; 1096 files) at 3e4a82300d. Arms: pglite on every
file, pg on the Postgres-lane files, embedded (Rust addon) on the engine-parity files. Each head-red file was then
rerun at 9feab09a97 (only test, script, type, generated, layout and the 855f306f6a fix land after 3e4a82300d).

| Arm | Base files / pass / fail / red | Head (3e4a82300d) | Head with the red files rerun at 9feab09a97 |
|---|---|---|---|
| pglite | 1030 / 13539 / 143 / 38 | 1096 / 13832 / 156 / 39 | 1096 / 13849 / 139 / 35 |
| pg | 418 / 3705 / 13 / 11 | 470 / 3910 / 14 / 11 | 470 / 3910 / 14 / 11 |
| embedded | 220 / 1567 / 0 / 0 | 225 / 1590 / 0 / 0 | 225 / 1590 / 0 / 0 |

- New red at head vs base, and how each ended:
  - guest-notes-stamp-access (pglite 6/1) and remote-admit-dispatchers (pglite 34/1): stale expectations from A1 and
    M19, updated test-only (see Regressions); 7/0 and 35/0 at 9feab09a97.
  - check-remote-flag-reads (6/12) and cli-flag-validation (37/1): red only because 3e4a82300d is before the ratchet
    scope and the 51ba17dc53 regen; 18/0 and 38/0 at 9feab09a97.
  - engine-surface-coverage (9/2) and entity-card-perf.slow (4/2): load flakes; 10/1 and 5/1 at 9feab09a97, the same
    as base (the one base failure each: `disconnectDeadline` unclassified; the perf budget).
  - requester-scope (pg 28/1): base red too (the base summary line lost its counts; the base log says 28/1, and pglite
    is 28/1 at both).
  - rust-arm-harness (new file, 45/1): the known date case, red at base as listed in the matrix.
- Every other head-red file fails at 9feab09a97 with the same counts as at base (pglite 31 files, pg 10 files; requester-scope as above).
- Green at head, red at base: access-who-can-read-owner-only, engine-parity/held-fence-cells, file-register,
  forget-door-landed-gst2517 (pglite).
- Base-red (pglite, unchanged): access-archived-personal-source.serial, access-labelled-only-fail-closed,
  access-member-personal-sources{,.serial,-as.serial,-preview.serial}, access-owner-protected-sections-gst3058,
  access-ungranted-member-writes, access-writes, disabled-member-write-parity, engine-sql-caller-raw-sql-pins,
  engine-surface-coverage, entity-card-perf.slow, explicit-read-admission-5081, fact-relevance-entity-first,
  facts-conversation-sites-sql-pin, gpt9-receipts-engine-parity, owner-private-fact-{edits,reads}-gst3064,
  published-works-gates, relational-reads-sql-pin, remote-postgres-hook-budgets.serial, requester-scope,
  rust-access-{derive,record,selfcheck-mode}.serial, rust-engine-capital-read, rust-engine-legacy-spelling-write,
  rust-owner-ipc-remote-check.serial, rust-served-trust-floor-inventory, rust-session-owner-reads.serial,
  search-operator-meeting-quote, search/output-redaction.serial, serve-stdio-roundtrip. Base-red (pg): the pg copies
  of access-labelled-only-fail-closed, access-member-personal-sources, access-owner-protected-sections-gst3058,
  access-ungranted-member-writes, access-writes, owner-private-fact-{edits,reads}-gst3064, published-works-gates,
  requester-scope, rust-session-owner-reads.serial, search-operator-meeting-quote. Caveat (as in r18): the pglite arm
  sets no addon, so the rust-* serial files run there without it.
- Summaries: `/var/tmp/r19/s/{base,head}.summary`, final reruns `/var/tmp/r19/s/final/final.summary` (machine-local).

## Census (b2b0697c5e)
`bun scripts/rust-census/census.ts`, Postgres arm on, 1649 s. cli 279: 235 equal, 18 differs, 13 refused, 13 skipped;
mcp 194: 175 equal, 5 differs, 14 refused. Same totals as the committed r18 report. Row by row (472 keys; the 279 vs
278 gap is still the labelOf duplicate key `volunteer-context --window "user: 爱丽丝 said hi" --json`): one change,
`salience` pg cell equal -> differs (score from wall-clock decay, known). The sync row read equal this run. The
committed report was kept. 855f306f6a changes only a remote member's context_pack core block, which the census does
not run.

## Sizes vs 060865e1b3
220 files, +9564/-954 (at 9feab09a97). Source: src 121 files +1105/-524 (119 without the 2 generated files, +1102/-521), rust 9 files
+458/-18, plugins 1 file +24/-24 (generated bundle). Other: test 81 files +7135/-59, scripts 5 files +801/-307,
.github 1 file +11/-4, docs 2 files +30/-18. facts.ts 1509 -> 1507; private-visibility.ts 1498 -> 1498; context.ts
1356 -> 1376 (cap 1500); verbs.ts 1200 -> 1200; hybrid.ts 1566 -> 1566; search.ts 1503 -> 1503; page-prepare.ts
1515 -> 1480.

## Residuals (named)
- Known gaps in `inventory-r19.md`: D2 assertFactNotWithdrawn and the stored-writer-bit family (facts-prepare.ts:347,
  forget-prepare.ts:139/147, page-edit prepareSegmentedEditMutation), which wait for the D1 option A storage-format
  change; replacementVisibility; forget keeps local write trust; X4 M18 CI cost; the M07/M10 addon revert-red; the
  pins added after their fixes; 5 parity files with no served-set row; crag-think serial row.
- needs_other_owner list in `inventory-r19.md`.
- Item 12: the `--as` path still skips the MCP admission pipeline (rechecked; one OPEN notice-only parity row).
- Base failures: module-size 4, function-size 3, page-body-readers 5, serial-files 1, the 7 base-red served files,
  and the base-red rerun files above.
- labelOf not changed; the census sync row is flaky under load.

## Scripts (`scripts/`, `inv-tools/`)
- `arms.sh <tag> <file> [arms]` (env WT, DB, LOGDIR, ADDON): one file on pglite, pg, embedded, served, config.
- `item.sh`: red at fix^, green at fix, revert with `git show <fix> -- src scripts | git apply -R`.
- `rerun2.sh <tag> <list>` (env WT, DB, ADDON, P): pglite (P-way, serial files one at a time), pg for Postgres-lane
  files, embedded for parity files; writes `<tag>.summary` (file arm rc pass fail). Its pglite arm sets no addon, so
  rust-* serial files need the addon env.
- `rerun-help.sh <tag> <list> pgrev|embedded`: an extra worker on its own DB that skips files already in the summary.
- `served.sh <tag>` (env WT, J): served env and config sets. `gates.sh`: the static gates. `add-lanes.sh`: Postgres
  lane rows for new tests.
- `inv-tools/`: inv.py (scanner), dump.ts, checker.ts, matrix.py, fill.py, mkcreated.ts.
