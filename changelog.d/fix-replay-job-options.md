**A replayed job runs under the timeout, lease, stall budget and quiet hours of the job it repeats.**

### Fixed
- `replay_job` copied a job's queue, priority, retries and backoff into the new job but not its `timeout_ms`, `lock_duration_ms`, `max_stalled` or `quiet_hours`. A replay of a job submitted with `--timeout-ms` got no timeout (or the handler default), so the wall-clock sweep dead-lettered it as `wall-clock timeout exceeded` once it had run twice the lease times `max_stalled`, 5 minutes on the worker's default 30-second lease, where the job it repeated had hours; its stall budget and lease went back to the defaults and its quiet hours were dropped. The replay now carries those options too.
