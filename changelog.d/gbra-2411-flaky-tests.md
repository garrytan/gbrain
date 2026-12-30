**Tests that failed by chance on a busy machine are repaired.**

### Fixed
- The lock-wait, schema-migration deadlock, nested-transaction, `skillify --recent`, `context_pack` latency and OpenClaw gateway tests no longer depend on which work a busy machine happens to do first, and the Windows console test waits for a console window that is shown late.
- `bun run verify` now fails at once on a new `*.serial.test.ts` with no row in `scripts/serial-files.tsv`, and on an out-of-date `--tools-json` golden.
