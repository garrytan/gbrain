# Part 9 round 3: WAITS rows for READY-p9-3

| Test | Class | Waits on / fix | Owner |
|---|---|---|---|
| test/engine-parity/export-bytes.test.ts (case 1, Rust arm) | WAITS (pinned) | Rust does not serve beginSnapshotRead (engine_capability_missing, reason transactions), so `gbrain export` on a Rust brain prints `Error: Export failed: ...` and exits 1. The case pins that exit code and stderr on Rust (7ae07b6f2c); when Rust serves it, the pin fails and must flip to an export that succeeds and compares equal. C1-export-bytes-*.log | beginSnapshotRead on Rust: C1 carry lane if a C1 step reaches it, else the transactions post-part-9 backlog |
| test/part7-repair33-caller-bytes.test.ts | CLOSED at c98482db0c | 13/0 on the Rust arm, pinned pg16, after merging 7b cb7f780e47 (merge4-c98482db0c/sweep) | 7b (closed) |
| test/engine-swap-cli.test.ts | CLOSED at c98482db0c | 63/0 on the Rust arm, pinned pg16, after merging 7b cb7f780e47 (705cc32b08) (merge4-c98482db0c/sweep) | 7b (closed) |
| test/cli-contract.test.ts (setup --json, 1) | master red, master follow-up | fails on master 1cbb948a85 (with doctor and value: 3 fails), 7b 9f7deeca95 and part 8 76ff565473 (3 each), and b25f028624 (setup only); attribution/ | master follow-up for Ember main |
| test/e2e/shadow-off-cost.test.ts (Postgres, 1) | WAITS (relayed EMBER-p8-shadowoffcost-1) | green on master and 7b; red from part 8: 9fb1301e72 adds engine member listSharedSkillFollowSources, which the helper's /shadow\|follow/i name check rejects (test/helpers/shadow-off-cost.ts:89); attribution/ | part 8 |
| test/part5-rule409-reachable-guards.test.ts | environment | refuses to skip without PART5_RULE409_REACHABLE_PRODUCT=1 (the CI lane sets it, rust-addon-required.yml:182); 2/0 with it (merge4-c98482db0c/sweep/*PRODUCT-ENV.log) | test environment |
| test/engine-swap-kill.serial.test.ts | environment | fails only with DATABASE_URL set; 10/0 without it (engine-swap-kill-no-DATABASE_URL.log) | test environment |

Note: MERGE-export-bytes-red.log has no pass/fail counts: runExport's process.exit(1) ended the bun test process.
| test/engine-parity/part5-lineage-closed-direct.test.ts [postgres] | environment | green (33/0) on pgvector/pgvector:pg16@sha256:484e8380...; red on the floating pg16 tag (glibc 2.41): shadow_seed_fingerprint_context, lower()/[[:space:]] differs from master's en-us-v1 table at 27 code points; lineage-floating-pg16/ | environment + master en-us-v1 table |

Named limit: Postgres arm on pg16@sha256:484e8380 (glibc 2.36); a glibc 2.41+ Postgres refuses the shadow seed (fail-closed, master en-us-v1 table).
