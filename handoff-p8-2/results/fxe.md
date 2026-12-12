# fxe result
Pushed head: f08f7001bdc04341702ef721c236785a00412e11 (origin vorflux/part8-fxe, cut from part8-fxb 48f04b769d; includes plain merge of part8-fxd 04a27c56ab at 3057957783).

| ID | red | green | logs (/var/tmp/p8/logs/fxe/) |
|---|---|---|---|
| P8-G2-4 (currentHoldIds one read, new typed member listHeldGenerationInputRows, PGLite/Postgres/Rust) | f340bd80b8 | 431bcb45ee | G2-4-red.log (0 pass/2 fail), G2-4-green.log (2 pass), G2-4-revert-red.log (0 pass/2 fail), G2-4-parity-green.log (generation-ledger-members 8 equal, generation-reads-direct 3 equal, 12 pass 0 fail), G2-4-cargo-test.log |
| NO-EMBED-HINT doctor check | 35d345eeaa | d4cb30c830 | EMBED-HINT-red.log (1 pass/1 fail), EMBED-HINT-green.log (3 pass), EMBED-HINT-revert-red.log (1 pass/1 fail) |
| docs totals | afcc290f2f | | store-boundaries doc 8,814 -> 8,816 sites; 1,848 -> 1,850 |
| Regenerate generated files | f08f7001bd | | postmerge tag fxe-pm |

Tally pin: generation-ledger-members compared 7 -> 8 (test pin updated). No rust-tally.tsv / rust-managed-tally.tsv files exist in this tree, nothing else to update.
Final checks: cargo fmt --check 0, clippy (store, napi) 0, master-preserved PASS 0/10, guards bundle 327 pass 0 fail, setup-identity Rust arm 10 equal/1 typed refusal, 11 pass.

Not run: full `bun run verify`, full sweep, Rust revert-red for the new member (no baseline; TS revert-red is the proof) and for the doctor fix (TS only).

Pre-existing failures (not in files I changed):
1. test/postgres-rls-scope-inventory.test.ts wants "findLiveTakeId": "none" in rls-scope-inventory.json. Member comes from fxb 48f04b769d (engine-sql/takes-reads.ts). RLS golden left byte-identical to master; part 8 owner must decide.
2. test/engine-surface-coverage.test.ts: listCatalogRelations and readCatalogSchemaVersion unclassified (from fxd's keyspaces members in engine-members/part6a.ts). Not fixed by me.
Docs total: site count was already 8,815 vs doc's 8,814 before my change; my no_nul use-site added 1 (8,816); the other +1 came from fxb or fxd.
