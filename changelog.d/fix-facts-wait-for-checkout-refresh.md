**A checkout refresh no longer uses up a fact job's attempts or its paid model calls.**

### Fixed
- On a brain with a managed checkout, a `facts-absorb` job that runs while `gbrain sources refresh` holds the checkout now waits before it calls the model, and extracts once the refresh ends. A retry that only saves facts it already paid for waits the same way, and also when its page changed while it was being checked. Before, each try paid for an extraction whose write was then refused, and the job died after five tries with no fact saved.
- A refresh that starts during the model call still costs that attempt and one repeated call. The next try waits for the refresh to end, and the job still stops at its attempt limit.
- A retry saves facts only to the page they came from.
- `gbrain doctor` warns about fact jobs that have waited more than an hour on a checkout refresh, with the read-only `gbrain sources writer status` command as the fix, so a refresh that never ends stays visible.
- On Postgres, `gbrain doctor` also warns when queued fact jobs have waited more than an hour, or were due for a retry over an hour ago, and no job worker on any host has run a job on that queue in that time. The fix it gives is `gbrain jobs supervisor start`.

Jobs that already died this way are not retried automatically.
