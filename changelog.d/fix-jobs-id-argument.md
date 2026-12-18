**`gbrain jobs delete`, `cancel` and `retry` no longer act on a different job when the argument only starts with digits.**

<!-- behavior-change: jobs_id_argument_whole_integer -->

### Fixed
- `gbrain jobs delete`, `cancel`, `retry` and `get`, and `gbrain agent logs`, read the job id with `parseInt`. `gbrain jobs delete 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d` deleted job 9, and `gbrain jobs cancel 12,34` cancelled job 12 only. The id must now be a positive integer written in full, as it already had to be on a thin client, and `jobs delete`, `cancel`, `retry` and `get` refuse a second id instead of ignoring it.
