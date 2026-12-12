# Round 20 handoff (multi-user Rust Unit B; EMBER-mu-r20-1 + EMBER-mu-r20-carbon6-1)

Base 9feab09a97. Head 294d9b2c3c on vorflux/mu-unitB (fast-forward from 9feab09a97; no merge commit, no PR, no force push).
Work branch vorflux/mu-r20 (same head). Per-item evidence: `matrix-r20.md` (red / green / revert per arm).

## Lesson
A `--as` preview runs with `ctx.remote === false`. Read visibility must use `appliesHiddenCitationPolicy(ctx)` and the
scope helpers, never `ctx.remote` (C1 is this bug again: the core-sources filter keyed on the remote flag).
Second lesson: a fix that makes an error path louder (6b) must be run on the served set before it is called done; the
served set found that a rollback the server answers with a lost commit is a known outcome, not a rollback failure.

## Items (neon round 6 list 1-9 and carbon round 6 C1-C7)
| Item | Commits (test -> fix) | Status |
|---|---|---|
| neon 1 MUST policy.ts:93 federated owner-only skills on --as | 5aa2eebf7d -> a8444291ee | fixed |
| neon 2 MUST ratchet Rule 8 delete-and-recreate | 24284f3aa1 -> 4665a74ea0 | fixed |
| neon 3 MUST ratchet COMMENT-for-code swap | 24284f3aa1, 30bb4ffeba -> 4665a74ea0, b548fc129a | fixed |
| neon 4 (NOTE 7) scanner gaps | 30bb4ffeba -> 4747957fcf (scope change, 9 new reads) | fixed; limits named below |
| neon 5 (NOTE 5) backfill napi f64 + range > 0 | 309422d3d6 -> 865410dc04 | fixed |
| neon 6a (NOTE 6) declarePersistence in nested callback | c81c1b1531 -> b56a9bcca8 | fixed |
| neon 6b (NOTE 6) served rollback swallowed | ba493b178f -> e62abc4047; regression fix 80326a5a72 -> 294d9b2c3c | fixed |
| neon 7 Astra M03 | closed by 4665a74ea0, 4747957fcf, b548fc129a (with 3491526282) | closed |
| neon 8 (NOTE 4) timeline ::date whitespace / zones | 6f2d7387ca -> d2477ec980 | fixed; limits named |
| neon 9 (NOTE 8, optional) readableDeleted previewFloor | not done | residual (fails closed to [], no leak) |
| C1 MUST core-sources privacy | f90aebdb4b -> 58ee3bf8d9 | fixed (one deviation) |
| C2a/b/c ratchet rules | 24284f3aa1, 30bb4ffeba -> 4665a74ea0, 4747957fcf, b548fc129a | fixed |
| C3 MUST nested-callback write deadlock | 3da25b9087 -> 4c4be05bcf | fixed (pin edit named) |
| C4 timeline cast texts | 6f2d7387ca -> d2477ec980 | fixed with neon 8 |
| C5 eight stale reasons | b548fc129a | fixed |
| C6 harness pin due calendar day | 89508a5c78 -> 8516195b2d | fixed |
| C7 registration (served set + serial lane) | 552cb4f02a | fixed |
| shadow adapter digests | 0110e6d915 | regenerated (regen-all was stale) |

## Ratchet (check:remote-flag-reads at head, rc=0)
519 rows, 758 reads, ceiling 758, ceiling-ops 184 (unchanged). Classes: WRITE-TRUST 195 rows / 295 reads, TRANSPORT
256 / 386, COMMENT 68 / 77, OPEN 0; no TODO, GUESS or empty note. Scope-change commit 4747957fcf (marker
`# scope-change: scanner=2 ceiling=749->758`): 9 new reads, none in ops or verbs (served/remote-member-policy.ts
remoteMemberPolicy +1, guardedCall +2, guardedMember 2->6, TRANSPORT; core/brain-repo-durability.ts headMatchesOrigin
+1 TRANSPORT; core/feedback/record.ts sameContext 1->2 WRITE-TRUST). History walk: `git log --first-parent
--full-history -m`; a sha line alone no longer excuses a rise (one existing test tightened). CI: test.yml and
macos-validation.yml now fetch full history (fetch-depth 0); a shallow clone fails closed. C2b: optional 6th column
`comments`, 14 rows (sources_list now COMMENT; Ember counted 15). C2c: plain import/export specifiers are not counted.
Scanner limits (named): `const c = ctx; c.remote`, non-literal computed keys, `ns.alias(`.

## Gates at the final head (294d9b2c3c)
rc=0: check:regen-all (25 artifacts fresh), build:llms, check:remote-flag-reads, check:openclaw-plugin,
check:remote-privacy-reads, check:chunk-visibility, engine-sql-ratchet, engine-sql-dynamic, engine-sql-brands, jsonb,
jsonb-params, postgres-lanes, getpage-scope, engine-dynamic-import, test-isolation (plus --as-parallel on the C1 and C3
files), serial-files test 11/0, check-remote-flag-reads test 46/0, classify-tests, typecheck,
format-rust-served-set --check. Same as 9feab09a97: page-body-readers 5; module-size 4 (serve-http 953, hybrid 1566,
error-registry 1712, facts 1507); function-size 3 (publishMutation 310, connectServed 312, sessionCalls 305). No file
grows past its base size because of this round (served/engine.ts 238 -> 240, cap not reached).
Cargo (target /var/tmp/r20/target): gbrain-napi 3 suites 55/0; gbrain-store --lib timeline 54/0 (revert 53/1).

## Related rerun (list `rerun-files.txt`, 1097 files = the r19 list + the round's new or changed tests)
Run at 58ee3bf8d9 (wt-head; later commits change only the generated digests, rerun as shadow-adapter-identity 29/0 at
0110e6d915, and served/engine.ts, rerun below). Each head-red file was rerun at 9feab09a97.

| Arm | Head files / pass / fail / red | Head-red files at 9feab09a97 |
|---|---|---|
| pglite | 1097 / 13908 / 139 / 35 (bootstrap-hook-under-serve.serial 5/1 under load; 6/0 alone) | same files, same counts, except entity-card-perf.slow (head 5/1, base 4/2, perf budget) and rust-arm-harness (head 46/1, base 45/1: the C6 case is new; the 1 is the past-due stop pin) |
| pg | 470 / 3943 / 14 / 11 | same 11 files, same counts (14 fails) |
| embedded | 225 / 1596 / 0 / 0 | none red |

r19 head-at-9feab09a97 totals for comparison: pglite 1096 / 13849 / 139 / 35, pg 470 / 3910 / 14 / 11, embedded 225 /
1590 / 0 / 0. pglite red files are the r19 base-red list (access-*, disabled-member-write-parity 30/58, the rust-*
serial files without the addon, search/output-redaction.serial, etc.).
Served-engine importers rerun at 294d9b2c3c (pglite): page-purge-rerun 2/0, persistence-consumer-election 26/0,
remote-admit-dispatchers 35/0, rust-multiuser-fence-dispatch 1/0, rust-multiuser-switch-callers 3/0,
rust-served-txn-fairness.serial 0/0 (needs its env), rust-served-txn-retry 11/0, rust-served-wire 24/0.

## Served sets (J=2, head addon; 347 of 347 files on each route at 58ee3bf8d9)
- env: 12 red = the 7 base-red files with r19 counts (collate-persistence-b 23/1, credential-grant-writes 5/1,
  remote-links 8/2, served-remote-oauth-principal 7/2, served-remote-skills-catalog 2/1, served-remote-write-requests
  13/2, unbound-claim 2/1) + 5 regressions from 6b (chronicle-decision, managed-on-rust, multi-writer-conformance C11,
  oauth-clients, repair-history-kinds). All 5 green at 9feab09a97 and at 294d9b2c3c (env and config).
- config: 11 red = the same 7 base-red + managed-on-rust, multi-writer-conformance, repair-history-kinds,
  world-only-spelling-read; all 4 green at 294d9b2c3c (world-only also green at 9feab09a97).
- The 5 newly registered served rows (C7) pass on both routes at 294d9b2c3c: search-vector-backfill 5/0,
  served-as-preview-page-id-guards 2/0, transaction-failed-setting 3/0, transaction-page-lock-scope 3/0,
  transaction-settings-order 7/0.
- The full sets were not rerun at 294d9b2c3c; the red files and the new rows were.

## Census
`bun scripts/rust-census/census.ts` at 294d9b2c3c (head addon), Postgres arm on, 845 s. cli 279: 235 equal, 18 differs,
13 refused, 0 crash, 13 skipped; mcp 194: 175 equal, 5 differs, 14 refused, 0 crash. Same totals as the committed
report and r19. Row by row (472 keys; the 279 vs 278 gap is still the labelOf duplicate key `volunteer-context --window
"user: ... said hi" --json`): 0 changes in the Rust status or the Postgres cell. The sync row read equal this run (it is
flaky under load). The committed report was kept (the regenerated files were discarded).

## Sizes vs 9feab09a97 (source only)
src 7 files +62/-27 (6 without the generated digests, +60/-25); rust 3 files +122/-19 (timeline unit tests inside).
Other: test 12 files +692/-8, scripts 5 files +486/-112, docs 1 file +44/-6, .github 2 files +13/-3. Total 30 files
+1419/-175.

## Deviations (for the reviewers)
- C1: an audience branch beyond carbon's spec. Without it a shared (unbound) credential, or the owner key with a guest,
  group or several-member audience, still packed another member's personal-source core page. One line to drop if carbon
  objects. The x-qm-actor full-dispatch case could not be made red (attestedReadScope already narrows it), so it is a
  green guard plus a direct red unit test.
- C3: the expected-list pin in test/remote-admit-dispatchers.test.ts lost one duplicate
  `connection.request('call', member, args, { txn: ref })` entry (the special case merged into the default branch).
- C4: trim_ascii was not used because it misses \v; the parser trims the bytes the ::date cast trims.
- NOTE 7 was read as the ratchet's rule 7 and covered under C2b; flag if a different reading was meant.
- CI: fetch-depth 0 in test.yml and macos-validation.yml for the history walk.
- 6b regression: the 6b fix (e62abc4047) turned a rollback the server answers with a lost commit into a rollback
  failure, so a doomed served run no longer ran again. 294d9b2c3c keeps the callback's error when the rollback answer
  is itself a lost commit (a known outcome); every other rollback failure still ends the call (fail closed).

## Residuals (named)
- neon author's residuals 1-9 (ruled acceptable-as-named) stay as they were, except the 5 served-set rows and the
  crag-think serial row, which C7 closed.
- neon 9 / NOTE 8: remote-member-policy.ts:220,246 readableDeleted calls remoteArgScope(..., () => true) on a --as
  preview and fails closed to [] (no leak, preview parity gap).
- The SQL backfill range-0 loop in src/core/search-vector-backfill.ts (migrations v232/v245) is not touched.
- postgres.js `::date` parameter trap (18 sites; proposed `::text::date`): out-of-scope finding 8c4b0af9, Pending.
- C4 limits: named zones and one-digit-minute zones are refused (Postgres accepts them).
- Flaky census sync row (as in r19).
- Past-due stop pin: test/rust-stop-pins row for collate-persistence-b (executeRaw@page-prepare.ts, lane LM) was due
  2026-12-10; rust-arm-harness reports it. The date was not moved.
- Base failures above (module-size 4, function-size 3, page-body-readers 5, the 7 base-red served files, the base-red
  rerun files).

## Out-of-Scope Feedback
- postgres.js `::date` parameter trap (finding 8c4b0af9-64d4-4456-bae4-fa1fe117401e): Pending.

## Scripts (`scripts/`)
- `arms.sh <tag> <file> [arms]`: one file on pglite, pg, embedded, served, config.
- `item.sh`: red at fix^, green at fix, revert with the fix's non-test diff reversed.
- `rerun3.sh <tag> <abs-list>` (env WT, MODE=pglite|pg|emb, SHARD, N, DB, ADDON, P): related rerun; skips files already
  in the summary; writes `<tag>[-MODE-SHARD].summary` (file arm rc pass fail). The list path must be absolute.
- `served.sh <tag>` (env WT, ADDON, J): served env and config sets. `served-one.sh <tag> <route> <files>`: served files
  one at a time. `gates.sh`: the static gates.

## Next step
Gemini carbon + neon round 7 on 294d9b2c3c.
