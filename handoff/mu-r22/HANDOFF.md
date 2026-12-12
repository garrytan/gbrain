# Round 22 handoff (multi-user Rust Unit B; EMBER-mu-r22-1 + EMBER-mu-r22-astra-1 + EMBER-mu-r22-disk-1)

Base 3a7e88edec. Head e5049bd9a7 on vorflux/mu-unitB (fast-forward, 30 commits, 0 merges, no PR, no force push).
Work branch vorflux/mu-r22 (same head). Per-item evidence: `matrix-r22.md` (red / green / revert per arm).

## Lesson
A full `cargo test` of gbrain-store with debuginfo fills a 98G disk: its 289 integration test binaries took 81-82G in
rust/target/debug and the build stopped with "No space left on device (os error 28)". Run the full cargo suite with
`CARGO_PROFILE_DEV_DEBUG=0` and a disk guard (scripts/cargo-tests.sh), and check `df -h /code`, not `df -h /`
(`/` is a different device). Second lesson: guard-self-test.sh was red at base (the check-remote-flag-reads good
fixture had no `# ceiling-ops:` header); gates.sh now runs it.

## Items
| Item | Commits (test -> fix) | Status |
|---|---|---|
| G2 ratchet: scanner script deleted or renamed | dd3b3106c3 -> 49c8fab53a | fixed; SCANNER_VERSION stays 2 |
| G1 nested transaction through an enclosing handle in a nested callback | 32b78ebf1b -> b47f898e1b | fixed (Rust arms hung before) |
| G6 core block reads a bound key's own member once | 8af3a950b4 -> 0c794ff2c4 | fixed |
| G4 getTimeline after/before with NUL | 5630986496 -> 3d80c7aa7c | fixed; other parse_date callers are residuals |
| G5 parse_date bound before the fraction | 1461673881 -> 4d21ed6205 | fixed |
| G3 workspace clippy -D warnings | CI command -> da3a2150f6 | fixed |
| A1 MUST putPage blank body by JS trim | 63f4744828 -> 6a39c7cef8 | real, fixed |
| A2a squash onto a trunk | 9efe54ec8e (test only) | not real for 52cfac9222 and origin/master; 060865e1b3 squash fails (residual) |
| A2b guard fixtures | 2b4b39fb85 -> 8066920309 | real, fixed (fixtures only) |
| A3 SHOULD calibration tie by id text | 1231921c4d -> 69015632d9 | real, fixed |
| A4 M04 --as negative checks | 53f2c4538f -> 581aaa020d | real in the test, made stricter |
| A4 M17 endedWritePending message fallback | 5d1fe2b5ea -> b85f44287b | real, fixed |
| A4 M11 chronicleStore after a caught refusal | 93873fd6a1 -> 185e552212 | real (embedded only), fixed |
| A4 M12 held declaration vs a later nested transaction | b19816ce6f -> 962dd96dd1 | real (Rust arms), fixed |
| A4 M13 rollback failure dropped | d88374ff6c -> e6c6ee9cb2 | real, fixed |
| A4 M18 selfcheck on feature push | - | no change (named exception, docs/ci-event-parity.md:55) |
| Parity lists | 5789974e84 | coverage.tsv + tallies regenerated |
| Generated artifacts | e5049bd9a7 | adapter digests + structural-suites.tsv (regen:all) |

## Ratchet (check:remote-flag-reads at head, rc=0)
519 rows, 758 reads, ceiling 758, ceiling-ops 184 (all unchanged), OPEN 0. No scope-change commit, no marker.

## Pin changes
None loosened, no exact pin edited, no skip/only/todo/#[ignore]. M04 makes checks stricter. Tally and coverage rows
rise only for the new cases. Guard fixtures (A2b) gain the `# ceiling-ops:` header and one row each (good,
bad-ceiling) so each fixture fails only for the reason it names.

## Gates at the final head
rc=0: check:regen-all (after e5049bd9a7), build:llms, check:remote-flag-reads, check:openclaw-plugin,
check:remote-privacy-reads, check:chunk-visibility, engine-sql-ratchet, engine-sql-dynamic, engine-sql-brands, jsonb,
jsonb-params, postgres-lanes, getpage-scope, engine-dynamic-import, test-isolation (plus --as-parallel on iso-a4a/b/c),
serial-files, classify-tests, typecheck, format-rust-served-set --check, guard-self-test (61 guards).
Same as base: page-body-readers 5; module-size 4 (serve-http 953, hybrid 1566, error-registry 1712, facts 1507);
function-size 3 (publishMutation 310, connectServed 312, sessionCalls 305).
Clippy (CI command, in rust/): `cargo clippy --all-targets --locked -- -D warnings` rc=0 at the head.
Full cargo suite at the head (scripts/cargo-tests.sh, -j 4, CARGO_PROFILE_DEV_DEBUG=0): `cargo test -p gbrain-store`
rc=0, 289 test targets, 4119 pass / 0 fail; `cargo test -p gbrain-napi` rc=0, 3 targets, 55 pass / 0 fail.

## Related rerun (list `rerun-files.txt`, 1125 files = r21 list + calibration-profiles + guard-self-test test + 18 importers)
Run at e5049bd9a7 (main checkout, head addon). Each head-red file was rerun at 3a7e88edec (wt-base, base addon;
scripts/base-cmp.sh).

| Arm | Head files / pass / fail / red | Head-red files at 3a7e88edec |
|---|---|---|
| pglite | 1125 / 14979 / 133 / 31 | same 31 files, same counts, except two (below) |
| pg | 475 / 3985 / 13 / 10 | same 10 files, same counts |
| embedded | 229 / 1618 / 0 / 0 | none red |

- entity-card-perf.slow: head 4/2 in the run, 5/1 on a head rerun; base 5/1 (p99 perf budget under load, as r21).
- gpt9-receipts-engine-parity: head 3/2; base 2/3 in wt-base without an addon file (the rust case could not load),
  3/2 with the base addon. The 2 postgres cases fail at both.
No file newly fails at the head. No ENOSPC in any rerun or served log. (r21 at 3a7e88edec: pglite 1105 / 13990 / 138 /
34, pg 472 / 3955 / 14 / 11, embedded 227 / 1605 / 0 / 0.) An extra serial pg pass from rerun2.sh was stopped (the pg
shards already covered all 475 files).

## Served sets (J=2, head addon, full sets at e5049bd9a7)
347 of 347 files on each route.
- env: 6 red = the base-red files with base counts: credential-grant-writes 5/1, remote-links 8/2,
  served-remote-oauth-principal 7/2, served-remote-skills-catalog 2/1, served-remote-write-requests 13/2,
  unbound-claim 2/1. collate-persistence-b 24/0.
- config: the same 6 with the same counts; collate-persistence-b 24/0.
No new red file on either route.

## Census
`bun scripts/rust-census/census.ts` at e5049bd9a7 (head addon via GBRAIN_TEST_RUST_ENGINE_ADDON), Postgres arm on,
concurrency 3, 2131 s (under load; output to /var/tmp, committed report kept).
cli 279: 235 equal, 18 differs, 13 refused, 0 crash, 13 skipped; mcp 194: 175 equal, 5 differs, 14 refused, 0 crash;
member pass 194: 179 equal, 5 differs, 10 refused, 0 crash. Same totals as r21 and the committed report. Row by row
(472 keys): 0 Rust status changes, 0 member status changes; 1 Postgres cell change, `salience --json` (equal ->
differs), the same seeding-timestamp row as r21, not code.

## Sizes vs 3a7e88edec
src 9 files +117/-21 (clone-calls.ts +51/-9, failed-statement.ts +20/-0, optimistic-transaction.ts +17/-3,
store-members/transactions.ts +10/-3, served/engine.ts +6/-2, rust-engine.ts +5/-1, page-state/transactions.ts +5/-1,
core-sources.ts +2/-1, adapter-digests.generated.ts +1/-1). rust 5 files +91/-15 (timeline.rs +48/-3 includes its unit
test, calibration_profiles.rs +27/-9, clock.rs +9/-0, pages.rs +3/-1, napi transactions.rs +4/-2). scripts 2 files
+49/-16 (check-remote-flag-reads.ts +48/-15, structural-suites.tsv +1/-1). Source total 16 files +257/-52. Whole diff 33 files +745/-89.

## Disk incident (EMBER-mu-r22-disk-1)
`/code` (/dev/nvme0n1, 98G) reached 100%; my first reply wrongly quoted `/` (23%), corrected in the next message.
Cause: rust/target/debug (81-82G, debuginfo test binaries). Deleted twice; the second full cargo run refilled it, so
the full suite was rerun with CARGO_PROFILE_DEV_DEBUG=0 (deviation from CI's debuginfo profile; same code). Kept the
addon build dirs and the bun cache; no Postgres containers existed; removed the item worktrees and /tmp templates.
`git fsck` clean afterwards. `df -h /code` at 21:02 UTC: /dev/nvme0n1 98G, 25G used, 69G free, 26%.

## Residuals (named)
See matrix-r22.md "Residuals": G4 parse_date NUL gaps; A1 other Rust trim guards; A2a 060865e1b3 squash; M04 ~40
other asCliCall callers; M11 only chronicleStore tested; M13 single-writer neighbours (rust-engine.ts ~:1047 / ~:1079);
M18; intermittent pg withPrivacyHoldReplies. Plus: base failures above, base-red rerun and served files, and local-only
leftover branches vorflux/r22-a4-tx and vorflux/r22-a4-tests (not pushed).

## Scripts (`scripts/`)
Same as r21; gates.sh adds iso-a4a/b/c and guard-self-test; new head-a4.sh (integrated head reruns), msg-filter.sh
(commit message rewording), cargo-tests.sh (full cargo suite with a disk guard), base-cmp.sh (head-red files at base).

## Next step
Gemini/Astra review of e5049bd9a7; ruling on the A2a 060865e1b3 path.
