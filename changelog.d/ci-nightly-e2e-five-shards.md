**The nightly E2E run splits its two longest jobs five ways instead of four, so a slow runner no longer cancels the night.**

### Tests
- Nightly full-corpus E2E (`coverage-full-e2e`) and the order hunt run on five shards. On Dec 17, 20 and 21 a shard on a slow runner hit its job time limit and the night was cancelled.
- The order hunt now runs every E2E file once a night. Each shard shuffled with its own seed, so a night ran about two thirds of the files and repeated some.
- The `gbrain doctor` goldens no longer read the host shell's `CLAUDE_CONFIG_DIR`, which made them report Claude Code as installed.
- `test/migrate-embeddings-flow.serial.test.ts` resets the exit verdict it sets, so a later test file in the same process no longer sees exit 3.
- `test/forget-door-landed-gst2517.test.ts` resends a write that is still pending with the same `request_id`, as the reply asks, so it no longer fails when the replay takes longer than the 5-second reply wait.
- `test/brainbench-trust-mutations.serial.test.ts` runs each poisoning probe only on the brain it checks: 118 seconds instead of 180, against a 300-second limit.
