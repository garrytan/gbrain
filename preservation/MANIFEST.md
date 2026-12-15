# Part 8 preservation manifest

This branch preserves local work for the Rust part 8 pull request
(https://github.com/garrytan/gbrain/pull/11810) that is not on the pull request branch.
The pull request branch on origin stays at 224f45853139baf40bae33d3a88d9f07c11c2218.

## Local HEAD

- Local `vorflux/part8-r1r3-fix` HEAD: `760e06551d680edf763852dc096ebbbe2e75c9dc`.
- This branch adds only `preservation/` on top of that HEAD.

## Local commits not on the pull request branch on origin

| Commit | What it is |
|---|---|
| `5dc95ca4a0` | Plain merge of master `83014ab14e` into the part 8 branch. No conflicts. |
| `760e06551d` | Updates the store boundary plan's import totals and the two pair rows for the restore keyword hold (680 pairs, 8,970 to 8,972 sites; allowed direction 6,473 to 6,475 sites). |

The second commit fixes the one failure in the full Test run 49451033384 on 224f458531
(test/rust-engine-store-boundaries.test.ts, "review 14").

How the totals were derived: `check-store-boundaries.mjs` has no doc generator (its modes are
check, `--edges`, `--allowlist` and `--self-test`). The evidence tarball has the two scripts used:
- `h136/doc-totals.mjs` sums `node rust/scripts/check-store-boundaries.mjs --edges` the same way the
  test does, and prints the rows for named pairs. Output on the local HEAD (`h136/totals-head.out`):
  `pairs 680`, `sites 8,972`, `allowed_pairs 382`, `allowed_sites 6,475`, plus the
  `keyword -> write_scope` (3 sites, not test-only) and `restore -> write_scope` (2 sites) rows.
- `h136/apply-totals.py` writes those values into the doc. Run on the tree before the restore fix
  (1425278e45), it reproduces that tree's doc byte for byte (`h136/totals-old.out`).

## Stashes

`git stash list` is empty. No stash was used.

## Worktrees

| Worktree | Branch | HEAD | Dirty | Unpushed |
|---|---|---|---|---|
| /var/tmp/p8/wt-merge | vorflux/part8-r1r3-fix | 760e06551d | No (ignored files only) | 5dc95ca4a0, 760e06551d (preserved here) |
| /var/tmp/p8/wt-hold | vorflux/rust-embedding-refusal-held | 33120ceeb1 | No | No (origin is at 33120ceeb1) |
| /var/tmp/p8/allowlist/wt | vorflux/pregate-allowlist-oauth-census | 1f99a9523a | No | No (origin is at 1f99a9523a) |
| /var/tmp/p8/wt-pres | vorflux/part8-preserve-760e06551d | this branch | No | pushed with this commit |
| /code/garrytan/gbrain (main tree) | master | 5a8279cca5 | No | No |

`git status --porcelain` in the main tree is empty (no untracked files). Ignored files in
wt-merge: `.context/`, `.gstack/tmp/`, `rust/target` (a symlink to the shared Cargo target
directory), `test/fixtures/pglite-snapshot.tar`, `test/fixtures/pglite-snapshot.version` and four
`test/fixtures/.pglite-snapshot.lock.dead-*` directories.

## Local checks on 760e06551d (h136/gates.out, logs in h136/g/)

- Clean (exit 0): typecheck, check:regen-all, module-size, function-size, engine-sql-ratchet,
  engine-raw-sql-ratchet, both JSONB guards, getpage-scoped-write, master-preserved,
  orphan-modules, store boundaries, engine-sql-dynamic, postgres-lanes.
- verify 110 pass, 0 fail, 1 skip. CI script tests 0 fail. Rust CLI parity 46/0.
- Rust init files 48/0, parity files 98/0 (Postgres and PGLite, addon h135).
- Named red files: the same 13 failures as before, with and without binding probes.
- Round set 472 pass, 0 fail. It includes rust-engine-store-boundaries, part7b-71b-master-sql-pin,
  engine-sql-sql-text, engine-parity/coverage, backup-rust-roundtrip,
  config-reader-keys-registered, part7b-74-b-callers and master's two new test files
  (oversized-refusal-notice, setup-hermes-mcp).
- The full local unit suite (`bun run test`) was started and then STOPPED after about 16 minutes,
  with about 14 of 6,580 files done and 0 failures so far (`h136/full.log`). It has no result.

## The 13 named red cases (deliberate, open on purpose)

- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 listFactsByEntity (fact rows): a write origin nested 127 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 listFactsByEntity (fact rows): a write origin nested 128 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readBriefWorldFacts: a write origin nested 127 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readBriefWorldFacts: a write origin nested 128 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readRowTrustRows (fact row): a write origin nested 127 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readRowTrustRows (fact row): a write origin nested 128 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readRowTrustRows (take row): a write origin nested 127 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readRowTrustRows (take row): a write origin nested 128 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readRowTrustRows (timeline row): a write origin nested 127 deep is accepted and comes back as the same object
- DEEP-STORE-127, a 127- or 128-deep write origin on a fact, timeline row or take (red: the Rust write is refused) > DEEP-STORE-127 readRowTrustRows (timeline row): a write origin nested 128 deep is accepted and comes back as the same object
- PREC-NULL-1, a shallow timeline or take trust row (red: Rust answers precedence null, SQL leaves it out) > PREC-NULL-1 readRowTrustRows (take row): a shallow trust row is the same row on every engine, precedence included
- PREC-NULL-1, a shallow timeline or take trust row (red: Rust answers precedence null, SQL leaves it out) > PREC-NULL-1 readRowTrustRows (timeline row): a shallow trust row is the same row on every engine, precedence included
- VALCOUNT-1, a result over 1,000,000 JSON values (red: Rust rejects it) > VALCOUNT-1 listPages: a list of pages holding over 1,000,000 JSON values comes back whole on every engine

## The 10 RawValue edge cases (Rust addon required lane)

File: test/engine-parity/part8-rawvalue-final-red-ext.test.ts, suite "engine parity: part 8
RawValue final red cases, extension". Failing on 224f458531 and on 9abd5c7978:

- ext edge: a frontmatter value (NaN) through putPage and getPage
- ext edge: a frontmatter value (NaN) through a segmented shell, seal and reopen
- ext edge: a frontmatter value (Infinity) through putPage and getPage
- ext edge: a frontmatter value (Infinity) through a segmented shell, seal and reopen
- ext edge: a frontmatter value (-Infinity) through putPage and getPage
- ext edge: a frontmatter value (-Infinity) through a segmented shell, seal and reopen
- ext edge: a frontmatter value (lone surrogate) through putPage and getPage
- ext edge: a frontmatter value (lone surrogate) through a segmented shell (refused on SQL)
- ext edge: a frontmatter value (undefined array item) through putPage and getPage
- ext edge: a frontmatter value (undefined array item) through a segmented shell, seal and reopen

Answer: deliberate. The file header says "Red tests only: no fix is in this change." (line 21).
Commit 0faf9e948c ("Add red parity tests for JSON the Rust engine misreads, refuses or rounds")
added the file on part 8 only. Each case expects what PGLite and Postgres do today. The pull
request body names them only as "the rawvalue red files (10 cases)"; it does not list them one
by one as known losses yet. There is no separate red-register file in the repository: the pull
request body is the register.

**DECISION C: the config-for-update allowlist line**

Proof that a product registered-key check cannot be added:
- The SQL arms accept any key: src/core/engine-sql/part7b-7375-t.ts:47-49 runs `SELECT value FROM config WHERE key=$1 FOR UPDATE` with the caller's key. Master runs the same raw statement at src/core/repair/content-receipt-root.ts:113 (master 83014ab14e).
- The parity tests require the Rust arm to answer unregistered keys the way the SQL arms do: test/engine-parity/part7b-7375-t.test.ts:232 (`'part7b.t.config-missing'`), test/engine-parity/locking-reads-read-only.test.ts:45-46 and :66-67 (`'locking-reads.present'`, `'locking-reads.missing'`). A Rust-only refusal breaks those cases.

Every caller of the Rust config-for-update read (src/core/rust-engine/store-members/part7b-7375-t.ts:46-49):
- src/core/repair/content-receipt-root.ts:106 `tx.readConfigForUpdate(key)`. This is the only src caller. The key is `row.key` from `readContentReceiptBinding` (same file, line 55), built in SQL as `'shared_skills.content.v1.'||s.id||'.'||s.incarnation::text` (src/core/engine-sql/part7b-7375-t.ts:38). It has no literal key. It falls under the registered prefix `shared_skills.content.v1.` at test/helpers/config-reader-registry.ts:91.
- Test-only callers: test/engine-parity/part7b-7375-t.test.ts:230, 232, 243; test/engine-parity/locking-reads-read-only.test.ts:45, 46, 66, 67; test/part7b-7375-t-rust-adapter.test.ts:46.

Exact allowlist line (test/helpers/config-reader-registry.ts:198-200), next to master's own parameter rows for the generic Rust config member (line 195) and doctor-checkpoints (line 197):
```
  // readConfigForUpdate's one src caller (src/core/repair/content-receipt-root.ts) passes the receipt key
  // readContentReceiptBinding builds, shared_skills.content.v1.<source>.<incarnation> (internal state above).
  { file: 'src/core/rust-engine/store-members/part7b-7375-t.ts', expr: 'key', why: P },
```
The guard at test/config-reader-keys-registered.test.ts:109 accepts only `why: P` for a parameter read.

- C1 (recommended): accept the line as is. It matches master's precedent for the generic Rust getConfig member (registry line 195).
- C2: change the Rust member to refuse keys outside registered prefixes. This breaks the 3 parity cases above, so it also needs the SQL arms changed. That is new scope.
- C3: drop the line and leave config-reader-keys-registered red (18/1, the same as 7b head 78a746ea39).

**DECISION 7375-t: test/part7b-7375-t-rust-adapter.test.ts against 7b 78a746ea39**

Command: `git diff 78a746ea39 HEAD -- test/part7b-7375-t-rust-adapter.test.ts` (61 lines, two hunks):
- The null-piece block, the test at line 61 "readContentReceiptBinding makes one native read for the whole join...", has no hunk: it is byte-identical. 7b replaced the old null-piece assertions itself in 4869cfe6ef, and part 8 carries that file at 4869cfe6ef.
- Hunk 1 (`@@ -17,29 +17,26 @@`): 7b expects exact SQL cast errors (`22003`/`22P02`) and a `2 ** 32` bigint call. These come from 7b's 754bd8222e (exact SQL cast errors, +13/-10 in this file) and b931409acb (ids past 2^31/2^32/2^53, +2/-1). Neither commit is in part 8, so part 8's product still refuses with `engine_capability_missing`, and the test checks that.
- Hunk 2 (`@@ -49,13 +46,14 @@`, plus `pingStoreWith: null` in hunk 1's fake): part 8's own 2b51a0f2dc (a locking read in a read-only transaction refuses with 25006). It adds the `pingStoreWith` call. It is not in 7b.
- Check: `git diff 4869cfe6ef HEAD -- <file>` is only the 3 lines of 2b51a0f2dc.

- T1 (recommended): accept the block identity. Leave 754bd8222e and b931409acb to 7b. Porting their test lines alone would fail, because part 8 lacks their product change.
- T2: port 754bd8222e and b931409acb (product and tests) into part 8. That is new scope.

## Only on local disk (not pushed)

- Rust addons in /var/tmp/p8/addons/ (29 files, about 80 MB each, about 2.2 GB). The current one
  is h135.node, built from the restore fix; it can be rebuilt with `bun run rust:build`.
- The shared Cargo target directory /var/tmp/p8/target-fix (about 91 GB).
- /var/tmp/p8/scripts/zz_p8_dump (308 MB of old scratch output).
- Local Postgres test databases in the Docker container p8-pg-ci (gbrain_test_*, h132_*_test).
- Body drafts and editor are in the tarball (h132/body/, h135/edit2.py); the gates-lines file
  that edit2.py needs was never written.

## Evidence tarball

`preservation/part8-evidence.tar.gz` (about 1.8 MB, 1,273 entries): /var/tmp/p8/h117, h132, h133,
h134, h135 and h136 in full, plus the small helper scripts from /var/tmp/p8/scripts. It holds the
gates and classify logs, the named-red fail lists, the SQL-text golden logs, the master re-render
proof (h134/render-master.ts, master-render.json, pin-new.json), the restore root-cause report
(h134/rt/REPORT.md), the CI shard 51 log and the boundary totals scripts and their output.
