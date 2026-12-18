---
important: data-loss
---
**Jobs CLI subcommands and agent logs now validate numeric flags, job IDs, and prune arguments strictly so malformed inputs fail closed instead of deleting unintended rows or spinning tight loops.**

<!-- behavior-change: jobs_cli_strict_arg_validation -->

### Fixed
- Require a strict integer >= 100 ms for `gbrain jobs watch --refresh-ms` (both CLI and `runWatch`) to prevent 1 ms busy-loop database polling on `NaN`, `0`, negative, or suffixed values, and update `jobs watch --help` to document both space and equals forms (#12469).
- Validate `--concurrency`, `--max-crashes`, and `--health-interval` strictly in `gbrain jobs supervisor start`, harden `--health-interval` in `gbrain jobs work`, and fail safe in `resolveHardStopMaxCrashes`, `buildWorkerArgs`, and `ChildWorkerSupervisor` so invalid values never disable the crash-loop breaker (#12470).
- Validate `gbrain jobs list --limit` as a strict positive integer before database or remote calls (#12468), and require whole digits in `parseMaxRssFlag`, `parseMaxWaitingFlag`, and `resolveWorkerConcurrency` so inputs such as `512gb`, `0gb`, and `5abc` cannot misconfigure limits or disable the RSS watchdog (#12471).
- Require a full positive integer job ID and reject extra arguments in `gbrain jobs delete`, `cancel`, `retry`, `get`, `wait`, and `gbrain agent logs` so prefix-matching strings like request UUIDs or comma lists never act on unintended jobs (#12438).
- Register `gbrain jobs prune` in strict argument validation (both CLI dispatch and in-process entry) so non-day `--older-than` units, ignored filters (`--status`, `--queue`, `--name`), equals forms, duplicates, and positionals exit 2 without deleting rows, and fix `jobs prune --help` to state that failed jobs are kept (#12446).
