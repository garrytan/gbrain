**Tests on a managed Postgres brain keep `GBRAIN_HOME` at that brain's home for the whole test, so the test process never prepares a write its CLI child queued under another host id.**

### Fixed
- `test/household-replace-blank-selector.test.ts`, `test/remove-link-strict-optional-13044.test.ts` and `test/e2e/serve-delegated-managed-sync.serial.test.ts` used to set `GBRAIN_HOME` only around single calls. A write the CLI child admitted sits in the brain's shared `persistence_requests` queue, and whichever process polls first prepares it, reading the host id from its own current `GBRAIN_HOME`: the test process minted the test default home's host id and refused with `owner_unavailable` (host_mismatch). No assertion changed; the product code is untouched.
