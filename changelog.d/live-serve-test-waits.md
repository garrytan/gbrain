**The test for CLI reads beside a running `gbrain serve` waits until the server holds the brain.**

### Tests
- `test/cli-reads-under-live-serve.serial.test.ts` took the first successful `gbrain get` as proof that the server was up. On a slow start that `get` opened the brain itself, and the next read failed with `pglite_busy`. The test now waits until the server process holds the brain's lock. No assertion changed.
