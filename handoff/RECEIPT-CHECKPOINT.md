# Receipt checkpoint 4105e3f39b

Status: BLOCKED, not READY. Product branch pushed; no PR, CI dispatch or GitHub comments.

## Work
- Receipt source +547/-36 at initial receipt commit 47fd1a9562. Final additive placement and upstream changes make HEAD-vs-accepted source proxy +603/-63; upstream part 5 contributes some of that delta.
- Current product 4105e3f39b includes master 9cb513fe61 and part 5 bcf4fbf0cd via plain no-ff merge d30867f6cf.
- Typecheck PASS. Verify 111 pass, 0 fail, 1 preexisting self-skip; final serial run 58 seconds.
- No-undo PASS (0/31).
- Census running at handoff authoring; update after result.
- Receipt populated parity: two cases each served on PGLite/Postgres, Rust two equal, zero refusal. This was with the first native receipt build. Later native changes remove an accidentally exposed source_incarnation field, add activeOnly filtering, use a core source-key existence check, and add expiry tests; native tests passed but addon must rebuild before claiming final parity.
- Native final receipt tests 4 pass: fixed expected bytes, corruption refusal, claims/holder leases, exact strict 15-minute expiry.
- Original promotion/synthesis and surface/access tests 30 pass, 0 fail.
- Prefix uniqueness test passed; keys.rs begins byte-for-byte with accepted checkpoint source, followed only by new prefix declaration.
- New receipt key family, prefix 0x34 (ASCII 4); existing layouts unchanged. keys.rs and keyspaces.rs register this addition.
- Six gap lines; first five unchanged; sixth exact owner-approved prose. Dedicated todo names lifecycle gap and throws if enabled before owning part wires it.
- No purge or source-deletion file edited by receipt commits.

## Shared additive registration files
- rust/crates/gbrain-store/src/keys.rs
- rust/crates/gbrain-store/src/keyspaces.rs
- rust/crates/gbrain-store/src/lib.rs
- rust/crates/gbrain-napi/src/families/mod.rs
- rust/scripts/store-boundaries/domains.tsv
- src/core/engine-members/doctor.ts
- src/core/pglite-engine/facade-members.ts
- src/core/postgres-engine/facade-members.ts
- src/core/rust-engine/member-access.ts
- src/core/rust-engine/members/doctor.ts
- src/core/rust-engine/store-members/index.ts
- src/core/rust-engine/owner-ipc/confirming-reads.ts
- src/core/statement-deadline.ts

## Own-block merge result and blocker
Full file inventories: RECEIPT-TRIAL-MERGES.md. Initial accepted baseline conflict sets: 0 / 324 / 324 / 316 for part5 / 7.3 / 7.5 / successor94. No new conflict file.
keys.rs and keyspaces.rs absent from all four conflict lists.
Part 5: clean, no own conflict hunk.
Native lib.rs, N-API families/mod.rs, domains.tsv, both SQL facades, statement-deadline: no conflict in inspected trials.
For parts 7.3, 7.5 and successor94: Rust member-access and store-members/index own blocks outside conflict hunks. Successor94 confirming-reads own block outside conflict hunks.
BLOCKER: src/core/engine-members/doctor.ts and src/core/rust-engine/members/doctor.ts have receipt blocks inside conflict hunks on parts 7.3, 7.5 and successor94.
Tried start, end, then stable middle between listLiveFencePageIds and readFenceScanRecord. The final position has an isolated six-line receipt-only HEAD conflict against an empty other side. No inherited conflict resolved.
Cause: Rust doctor map did not exist at merge base 3547379d0670ff71df8775c9c3dfab4e572453ad; both branches independently add incompatible map files. The doctor interface is also extensively replaced since that old base. Moving within either file does not meet the own-hunk bar.
Proposed decision: allow moving only receipt map registration to an additive block in src/core/rust-engine/members.ts and receipt interface augmentation to a new module declaration file. Leave the inherited doctor files at accepted content. Trial first before choosing. This is not implemented.

## Accounting
Using the same source proxy as previous checkpoint (src/rust/scripts; exclude tests/fixtures/generated/test_support/schema-embedded): own vs 51fe4d369b +3509/-1327; inherited base vs current master +15938/-1193. Final cap measurement waits for dependency landings.

## Honest intermediate losses
- Early native compile used the wrong scan_prefix signature, fixed before native tests.
- First caller rewrite script failed before writing; corrected, caller tests passed.
- Initial guard run overlapped native compilation: 15 failures, mostly resource timeouts and generated drift. Final serial verify passed.
- Todo initially lacked a callback required by typecheck; fixed.
- Existing rust-owner-ipc-confirming-reads test fails on accepted baseline too: seven preexisting read members lack IPC read classification (findPagesByTitles, probeTargetRows, hasGuestSource, bumpPageRetrievals, readExactSnippetChunks, listExactRescanChunks, resolveFrozenHits). Do not fix outside receipt scope.
- No new claim of full people promote Rust end-to-end support: other people candidate/move SQL remains outside this receipt slice.
