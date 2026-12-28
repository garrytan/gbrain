**A relay public key that starts with `--` is read as its flag's value, and three unstable tests measure what they mean to.**

### Fixed
- `gbrain relay mailbox keygen` can print a public key beginning with `--`. Asking for a mailbox with such a key failed with "unknown flag"; the key is now read as the value of `--pubkey` / `--x25519-pubkey`, and keygen keeps drawing until the key does not begin with `-`.
- `test/large-pages/segmented-file-drift.test.ts` replays a write that answered `write_pending`, as the other large-page tests do.
- `test/large-pages/remember-cost.test.ts` bounds the segments one splice writes: the shared counter summed every preparation of the write, and a slow runner can prepare a fact save twice, so the test reads the bytes of the last `spliceSegmentedBody` call instead.
- The two `test/remote-postgres-hook-budgets.serial.test.ts` tests that build a PGLite schema inside themselves allow 60 s instead of 10 s: the schema build alone took most of the 10 s on a busy runner, while the behaviour they check is bounded by the IPC backstop, not the test's timeout.
