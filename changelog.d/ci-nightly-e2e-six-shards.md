**The nightly E2E run splits its two longest jobs six ways instead of four, so the growing test suite fits its time limit again.**

### Tests
- Nightly full-corpus E2E (`coverage-full-e2e`) and the order hunt run on six shards. On Dec 17, 20, 21 and 23 a shard ran out of time and the night was cancelled.
- The order hunt now runs every E2E file once a night. Each shard shuffled with its own seed, so a night ran about two thirds of the files and repeated some.
- `test/migrate-embeddings-flow.serial.test.ts` resets the exit verdict it sets, so a later test file in the same process no longer sees exit 3.
- `test/forget-door-landed-gst2517.test.ts` resends a write that is still pending with the same `request_id`, as the reply asks, so it no longer fails when the replay takes longer than the 5-second reply wait.
