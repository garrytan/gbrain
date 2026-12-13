# Round 24 handoff (multi-user Rust Unit B; EMBER-mu-r24-1)

Base 77af6d881a. Head 46306bd99f on vorflux/mu-unitB (fast-forward, 54 commits, 0 merges, no PR, no force push).
Work branch vorflux/mu-r24 (same head). Per-item evidence: `matrix-r24.md` (red / green / revert per arm, pins,
findings, and the matrix-r23.md:88 correction).

## Lesson
Parity files that build their cases from a table broke `test/engine-parity/coverage.ts --write`: it reads each
parityTest's `methods` as an inline string-literal list. Four new files (nested-opening-members,
statement-errors-abort-transaction, revision-source-hint-callers, served-as-preview-deleted-guest-marks) were green on
every arm but did not regenerate coverage. They now declare one parityTest per case with a literal list, and a
describe-time check fails if a case has no parityTest. Second lesson: a fix across two workers (B3 in process, B3 served
client) only shows its served half at the integrated head; run the integrated item set before the report.

## Items (test -> fix; numbers in matrix-r24.md)
| Item | Commits | Status |
|---|---|---|
| A1 revision hint for granted remote keys and unbound stdio | 7e7346e5fb, c8dbd44cff -> ab7fe8f308 | fixed |
| B1 failed savepoint release counts as rolled back | 6a8ad3de10 -> fa3a360df1 | fixed (served; embedded already refused) |
| B2 ended kept sibling route | e7beb5aab3 -> 15c8cdd041 | fixed |
| B3 nested-opening by member and arguments | 8c5c3ffe26 -> 20a5b059fe, 461f77d798 | fixed, 31/31 on every arm |
| B4 refused statement aborts by error class | f0e2f16a35 -> 4f65ef6c06 (+ D4) | fixed, 12/12 on every arm; joins the served set |
| B5 served rerun per attempt | e7f9bed248 -> b79e3f64f6 | fixed |
| C1 owner_only as Postgres boolean input | c7352b8bbd.. -> a457ee8f53 | fixed (PGLite and Postgres were wrong too) |
| C2 owner holder aliases on Rust | f124525b5a -> a448f04178; pin 68b65fa3de | named raw_sql stop instead of a silent drop |
| C3 min_trust served delta read | 1d86cb7086 | test only; red on mutation |
| carbon 9 | be52080c96, 86f4c8099f | test split; tally 0 1 -> 1 1 |
| D1-D4 Rust text, timestamp, number and int4 rules | see matrix | fixed |
| G1 five always-skipped addon files | 2f02ab00db | run in rust-addon-required lanes with counts |
| G2 served set | 43114a0218, beb14b2801 | 12 files join |
| Base-red guards | 71ead500a2 | trust-floor inventory pin; stale raw-reads row |
| neon 8 stdio non-owner member sync_brain (ruling: fail closed) | 14c13478d6 -> cca04b4dc4, 46306bd99f | fixed: unknown_tool as HTTP and --as; owner and unbound stdio keep invalid_params |
| Integration | 5adc44c7b9, 49729afa32, fc7c0b0d4a, 4a0ed418fb, 15f4218862 | literal parity methods, coverage.tsv, adapter digests, serial-files row, timeline-int4-ids pin 1 0 -> 2 0 |

## Ratchets
check:remote-flag-reads: 519 rows, 758 reads, ceiling 758, ops and verbs 184, ceiling 184, OPEN 0 (unchanged).
check:rust-raw-reads: ok, 94 calls, 70 rows, 67 known-gap. engine-sql-ratchet: 54 methods, 15 domains.
Text-rule count 412 -> 413 (facts.rs trim_matches(is_pg_glibc_space) lines; projection_queue.rs 3 -> 2).
Parity coverage 2604/2633 (getConfig 91 -> 92, setConfig 211 -> 212 cases).

## Gates at the head
rc 0: regen-check (25 fresh), build-llms, remote-flag (OPEN 0), openclaw, remote-privacy, chunk-vis, engine-sql, engine-sql-dyn,
engine-sql-brands, jsonb, jsonb-params, postgres-lanes (2260/2261 + 1 allowlisted), getpage, engine-dyn-import,
test-isolation, serial-files, 13 per-file isolation runs (incl. the 7 new files), guard-self-test, ratchet-test, classify,
typecheck, served-set format, structural-manifest (597 suites, 3188 cases), rust-raw-reads.
Same as 77af6d881a (same files, no new row): page-body-readers 5, module-size 4 (serve-http.ts, hybrid.ts,
error-registry.ts, ops/facts.ts), function-size 3 (publishMutation, connectServed, sessionCalls).
Cargo (CARGO_PROFILE_DEV_DEBUG=0): clippy --all-targets -D warnings rc 0; gbrain-store 4134/0 (290 targets); gbrain-napi 56/0.

## Related rerun (rerun-files.txt, 1776 files: r23 list + round 24 new and touched files + importers + all 720 parity files)
pglite 1776 files 19745/139 (35 red files); pg 987 files 7159/13 (11 red files); embedded 720 parity files 4581/0.
All 46 red rows have the same counts at base (scripts/base-cmp.sh), except entity-card-perf.slow 4/2 vs 5/1, a timing
flake under load (head rerun 5/1). No file newly fails at head. neon 8 (after the rerun): new parity file 1/0 on all 5
arms; sync-brain-stdio-admin, as-preview-sync-brain-refusal, sync-brain-op-source-id green on pglite and pg;
guest-notes-contract 5/0; requester-scope 28/1 (base 28/1).

## Served sets (J=2, integrated addon)
370 of 370 files on each route; env and config: 5 red, all base red with r23 base counts: credential-grant-writes 5/1,
remote-links 8/2, served-remote-oauth-principal 7/2, served-remote-write-requests 13/2, unbound-claim 2/1.

## Self-check (scripts/selfcheck.sh, workflow env, no DATABASE_URL)
Mode proof 3/0 on each shard; shard 1/2 and 2/2 each ran 360 of 720 files: failed=0 mismatch=0 fence_missing=0.
The neon 8 parity file run alone in self-check mode: 1/0.

## Census (`bun scripts/trunk/addon-job-census.ts check`)
77af 13 PARITY_FAIL, e5 11, head 9; all 9 present at e5: engine-swap-two-host-pg.serial, gpt9-receipts-engine-parity,
rust-export.serial, rust-jsonb-key-order.serial, rust-served-stored-slug-claim.serial, rust-vector-search-cli.serial,
mu10-r4-claims (2 lanes), build-pglite-snapshot.ts and require-executed-tests.ts named. The 5 G1 files are fixed.

## Sizes vs 77af6d881a
Whole diff 59 files +2981/-259: src 13 files +207/-66; rust 15 files +947/-93; scripts 3 files +6/-1; .github 1 file +8;
test 27 files +1813/-99.
Largest: pg_timestamptz.rs +437 (new), pg_text.rs +144/-7, int4.rs +137 (new), clone-calls.ts +58/-8.

## Disk
/code 98G, 36G used, 58G free (38%). Worktrees and the scratch database are removed after the push.

## Residuals (named)
neon 7 (chronicleStore on an ended nested handle); neon 8 follow-on (config mcp.stdio_member binding and a disabled owner id are not covered by the ruling's ctx.stdioMember check); astra 9, 10, 15;
C2 raw_sql stop on Rust brains with an owner entity (needs typed owner-alias and person-page members); D2 narrower
forms; 22009 gap (every engine); D1 U+0085/U+1680; unasserted txe findings (matrix); census 9 base items; C3 future
design: key the session namespace by `#trust:<minTrust>`. From r23: C2 household_due (due 2027-01-15),
mu-145/161/166/167, mu-114/124/165, G4 parse_date callers, mu-188, UTC-midnight flake (hidden-citation-keyword-count),
rust-store-read-lane --test-hooks, mu-125/126/128/187.

## Scripts (`scripts/`)
arms.sh, items-int.sh, lanes.sh, gates.sh, cargo-tests.sh (with clippy), base-cmp.sh, rerun3.sh, served.sh,
selfcheck.sh, build-addon.sh, count.sh (text-rule counter), merge-matrix.py.

## Next step
Pair review of 46306bd99f; owner decision on the C2 stop.
