**Test and CI timing gates compare against a same-run machine reference, and the unit-job timeout leaves room for a slow machine.**

### Fixed
- The entity-card, context_pack and delta perf gates in `test/entity-card-perf.slow.test.ts` scale their latency budgets by a fixed piece of CPU and PGLite work measured in the same run (`test/helpers/machine-reference.ts`), so a slow test machine no longer turns them red while a real slowdown still fails.
- `test` unit shard jobs and e2e `coverage-full-unit` get a 45-minute timeout (was 22 and 30), twice the slowest observed shard job plus setup.
- `test/enforced-member-commit-push.serial.test.ts` is split into two files (`enforced-member-link-unlink.serial.test.ts` holds the link/unlink suite) so neither runs near the serial pool's 300 s per-file wall clock.
