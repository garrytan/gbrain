# Part 9 round 3: WAITS rows for READY-p9-3

| Test | Class | Waits on / fix | Owner |
|---|---|---|---|
| test/engine-parity/export-bytes.test.ts (case 1, Rust arm) | WAITS (pinned) | Rust does not serve beginSnapshotRead (engine_capability_missing, reason transactions), so `gbrain export` on a Rust brain prints `Error: Export failed: ...` and exits 1. The case pins that exit code and stderr on Rust (7ae07b6f2c); when Rust serves it, the pin fails and must flip to an export that succeeds and compares equal. C1-export-bytes-*.log | beginSnapshotRead on Rust: C1 carry lane if a C1 step reaches it, else the transactions post-part-9 backlog |
| test/part7-repair33-caller-bytes.test.ts | WAITS | listRekeyLosers, readPurgeReplaySchema (red on part 8's own baseline) | part 8 queue (relayed by Ember) |
| test/engine-swap-cli.test.ts (2) | WAITS | 7b fix 705cc32b08, arrives through part 8 | 7b via part 8 |
| test/cli-contract.test.ts (setup --json, 1) | inherited | same on b25f028624 and part 8 baselines | inherited |
| test/e2e/shadow-off-cost.test.ts (1) | inherited | same on b25f028624 and part 8 baselines | inherited |
| test/engine-swap-kill.serial.test.ts | environment | fails only with DATABASE_URL set; 10/0 without it (engine-swap-kill-no-DATABASE_URL.log) | test environment |

Note: MERGE-export-bytes-red.log has no pass/fail counts: runExport's process.exit(1) ended the bun test process.
