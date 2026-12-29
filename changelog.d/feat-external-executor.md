**An external executor can run a brain's background work: `jobs.executor = external`. Minions stays the default and nothing changes for it.**

<!-- behavior-change: external_executor_mode -->

### Added
- Executor ports in `src/core/executor/`: `JobExecutor`, `RecurringScheduler` and `WorkSignal`, with Minions as the built-in default adapter. The job operations, `gbrain jobs submit`, webhook and ingest submissions, `gbrain sync trigger`, embedding backfill, the facts-absorb hand-off and autopilot dispatch call the ports instead of the queue.
- `jobs.executor` config key (env `GBRAIN_JOBS_EXECUTOR`), default `minions`. A value no registered executor answers to is refused instead of silently falling back to Minions.
- `jobs.executor = external`: no worker, supervisor or autopilot starts, job submission refuses with `executor_external`, and work signals go to the `gbrain_events` outbox (migration v365, 7-day retention).
- Operations for the executor: `list_maintenance_phases` (read), `run_maintenance`, `plan_maintenance`, `submit_maintenance_result` and `list_events` (scope `executor`), the `executor` scope and grant profile, an `X-Executor-Run-Id` audit label, an optional signed wake push, and the `external_executor` doctor check.
- `run_maintenance` runs one bounded, repeatable slice of a cycle phase. `sync` syncs the source it names; phases that read files use that source's own checkout; `ingest` writes queued captures; `jobs_drain` runs the jobs some writes still queue.
- Error envelopes may carry `retry_after_ms` (first used by `maintenance_busy`).
- Docs: [docs/guides/external-executor.md](docs/guides/external-executor.md) and [docs/architecture/executor-ports.md](docs/architecture/executor-ports.md).
