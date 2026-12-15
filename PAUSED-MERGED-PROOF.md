# Paused merged-tree proof (EMBER-journal-15, paused by lead -83, 2026-12-15 ~07:42 PST)

Work in progress. Not for merge. No PR. The lead paused broad Rust v1 parity work after the bake-off decision.

## What this branch is

The journal, the C1 carry and the Rust part 8 proof, merged into one tree, plus test pins.

| Commit | What | Tree |
|---|---|---|
| bf67e11f1e (M1) | journal eb618840dd + part8-preserve 3014436d18 (25 conflicts) | f98d2901b5 |
| 3e1cfcb913 (M2) | M1 + carry 63be3830d3 (41 conflicts) | 3168ef656f |
| 5d67dafaca (M3) | M2 + carry a1bbe966f3, site 3 (2 conflicts, both generated) | 19641d85df |
| 8df73957ad (M4) | 16 test pins for Rust stops that moved, source-config-leak whitelist, adapter digests | 32ce188117 |

Carry SHAs: 63be3830d3d4519a549fd4b41a8a362617d6c46f, then a1bbe966f30f4f33e35ebe58a610b130bce173bd.
Generated files were regenerated with: `bun scripts/build-adapter-digests.ts`, `bun run build:openclaw-plugin`,
`bun test/engine-parity/coverage.ts --write` (at M3), `regen:all`.
Addon: built from M3 rust/ with `bun run rust:build`, sha256 fb9b246b44123e5084a183fa97d1a3f1501ad7a3a611973e78f368089b0b4861.

## What ran and passed

- `cargo test -p gbrain-store` on M4: 279 binaries, 3655 pass / 0 fail / 24 ignored (store crate recompiled).
- Full gate on M4: STOPPED by the pause before it finished; 245 files had completed. 3517 pass / 1 fail / 10 skip.
  The one red is `test/engine-parity/coverage.test.ts`: coverage.tsv is stale for `listFactsSince`
  (10 vs 9 cases) because M4 changed the activation-trust case methods. Fix: `bun test/engine-parity/coverage.ts --write`. Not done.
  Guards, typecheck and the check:* steps did not run on M4. On M2 typecheck was rc 0; M2 guards and verify were red
  (adapter digests, source-config-leak), both addressed in M4 but not re-run.
- 16 pinned files pass on M4 against the new addon (targeted runs).
- S2 hot-memory budget probe: pglite, postgres and rust equal at every budget (300 -> 284 used / 2 dropped).
  Carry's 247/11 used a different fixture that is not available here.
- Hot-memory facts: identical on pglite, postgres, rust (masked timestamps; empty diffs).
- readPageTrustRows serves on Rust (get-quoted, all 3 arms).
- Rust remember served end to end (CLI remember, forget, re-remember refused as fact_withdrawn, same as PGLite).
- Dynamic B probe: every forget entry runs with excludePrivate true; remote-forget-tier guard false everywhere.

## What is only partly proven or open

- activation-trust: 3 equal + 1 rustKnownGap, not the expected 4/0. The Rust persistence consumer refuses 2 raw reads:
  page-state/projections.ts:603 (selectWindowJobs) and :746 (rebuildPendingPageProjections).
- Rust stops still open: trust/page-write.ts:315 (edit of an existing page; post-bake-off item),
  search/fact-relevance.ts:369 (recall --question), content-drift-sweep.ts:106 (embed),
  store-members/pages.ts:35 readPageSnapshot excludePrivate (remote re-remember, remote delete_page).
- Rust findCrossEntitySemanticCandidates lacks the GST-6699 coarse ceiling (pinned as rustKnownGap).
- The 16 test pins exist only here; none are on vorflux/c1-journal.
