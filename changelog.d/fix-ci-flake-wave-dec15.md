**Fix six root-caused CI and runtime reliability bugs across decide egress, shadow Postgres capture hooks, hook IPC, supervisor readiness tests, repair admission tests, and guard self-test execution.**

### Fixed
- Batched decide egress queries now run inside the engine scope while clearing caller access so `owner_only` sources keep failing closed without blocking world-readable pages when a Postgres database also contains an `owner_only` source (#11799).
- Postgres shadow capture hook installation, removal, and reconciliation now lock brain tables in parent-first foreign-key order (`sources` before `pages`) and retry bounded `40P01` deadlocks, avoiding deadlocks against concurrent projection readers (#11827).
- Context IPC `roundTrip` now attaches socket listeners before connecting, and `hookUserPrompt` propagates caller deadlines above the default client timeout so slow test or host deadlines are honored without spurious disconnects (#11493).
- Supervisor process-group liveness checks now treat Linux `EXIT_DEAD` states and reused PIDs as dead, and restart tests wait on atomic handler-file publication (#11683, #11851, #10323).
- Repair per-item request-id tests now synchronize pending writes with a deterministic latch instead of an open-loop timer (#11796).
- `scripts/guard-self-test.sh` now runs guard test cases through persistent worker subshells and `scripts/check-skill-brain-first.sh` invokes `bun src/cli.ts` directly, cutting per-case fork overhead under the 30-second budget (#11737).
