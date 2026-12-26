**The GST-7048 sparse-checkout test holds `GBRAIN_HOME` at its brain's home for the whole test, so the test process never prepares a queued write under another host id.**

### Fixed
- `test/gst-7048-sparse-canonical-routing.test.ts` set `GBRAIN_HOME` only around single calls on a shared managed brain. The test process starts a persistence consumer there and keeps polling after the block restores the test default home, so a write left in the brain's shared queue would be prepared with the wrong host id (`owner_unavailable`). It now holds the home from the start of the test until the consumer is disposed. No assertion changed; the product code is untouched.
