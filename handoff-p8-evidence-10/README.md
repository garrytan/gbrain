# Part 8 evidence 10: stub-file checkpoint (EMBER-p8r9-ckpt-1, DECISION B)

Head: vorflux/part8-stubfix = 83b5cbb9da (8 test-only commits on d99c4150b9; 7 files, +68/-17; 0 lines in src/ or rust/).
vorflux/part8 and vorflux/part8-links are NOT moved (still d99c4150b9).

## Per-file red / green / revert-red (rust arm, pg16 pin, PART5_RULE409_REACHABLE_PRODUCT=1 for the checkpoint run)
| file | red (d99c4150b9) | green | revert-red | member stubbed |
|---|---|---|---|---|
| doctor-sync-freshness-working-tree | 0/4 | 4/0 | 0/4 | readDoctorSources, listOwnedContentRows, readLastSyncJob |
| doctor-sync-policy | 11/1 | 12/0 | 11/1 | readDoctorSources, listOwnedContentRows, readLastSyncJob |
| extract-rollup-schema-diagnostics | 6/1 | 7/0 | 6/1 | listOwnedContentRows (fails like executeRaw) |
| migration-host-work-owed | 23/1 | 24/0 | 22/2 * | readSourceState (throws like the old SQL stub) |
| part7-exact21-caller-output-capture | 13/3 | 16/0 | 13/3 | listWithdrawalSlugs, listPurgedPageFactCandidates, lockSourceRow |
| pathological/d9-dream-summary-overwrite | 4/1 ** | 5/0 | 8/2 ** | listPageStates (hook fires after the comparison read) |
| setup-verify-hardening | 27/1 | 28/0 | 27/1 | deletePage ifUnchanged (deletes nothing, like the old SQL stub) |

\* the extra red is "box ledger shape ... config get" — red on master 60489e6678 too whenever DATABASE_URL is set (23/1 on master, logs/stubfix and pt run); green with the rust arm alone. Inherited from master, not a stub gap.
\** red ran PGLite only (4/1); revert-red ran both arms (8/2 = the same test on pglite and postgres).

Each stub delegates to the engine-sql function over the stub's own executeRaw, so the SQL is the same as master's inline path. No assertion and no production code changed.

## Engine-stub sweep (logs/sweep)
3648 test files that stub an engine on part 8 (3593 on master; 3591 shared). Each file ran on PGLite (no DATABASE_URL): batches of 15, every file of a red batch rerun alone, serial files alone.
56 files red alone on part 8. Of those, red on part 8 and green on master 60489e6678:
- 26 red on part 8 and green on 7b cb7f780e47 and master (p8-own-red-final.txt). 24 of them were already red at a2f5fed0c2 AND at the part 8.2 head ac76ed1dc3 (before the w82m merge); import-capability-refusal red only on the part8 parent; rust-owner-ipc-remote-mark-tools red only on the part 8.2 parent.
- 9 red on 7b cb7f780e47 too (red-7b.txt): inherited from 7b.
- 2 were a stale local addon in rust/target only (rust-engine-private-reads, rust-cli-parity): green in a clean tree at the same head.
