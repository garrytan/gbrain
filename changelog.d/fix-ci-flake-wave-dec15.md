**Fix six root-caused CI and runtime reliability bugs across decide egress, shadow Postgres capture hooks, context IPC, supervisor tests, repair admission tests, and guard self-test execution.**

### Fixed
- Batched decide egress queries now run inside the engine scope while clearing caller access and hydrating the schema version when uncached so `owner_only` sources keep failing closed without blocking world-readable pages on Postgres (#11799).
- Postgres shadow capture hook installation, removal, and reconciliation now lock brain tables in parent-first foreign-key order (`sources` before `pages`), re-verify manifest state under the hooks lock, and retry bounded `40P01` deadlocks, avoiding deadlocks against concurrent projection readers (#11827).
- Context IPC `roundTrip` now attaches socket listeners before connecting and clamps non-positive or non-finite timeouts fail-soft, preventing missed synchronous connect events and unhandled timeout errors (#11493).
- Supervisor process-group liveness and restart tests now treat Linux `EXIT_DEAD` states and reused PIDs as dead without signaling reused PIDs during teardown, and wait for complete handler-file output while preserving duplicate-run detection (#11683, #11851, #10323).
- Repair per-item request-id tests now synchronize pending writes with a deterministic latch released in `finally` instead of an open-loop timer (#11796).
- `scripts/guard-self-test.sh` now runs guard test cases through persistent worker subshells with `/dev/null` stdin, safe `GUARD_SELF_TEST_JOBS` validation, and `INT`/`TERM` worker cleanup, and `scripts/check-skill-brain-first.sh` invokes `bun src/cli.ts` directly, cutting per-case fork overhead under the 30-second budget (#11737).
