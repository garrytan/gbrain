**Closing an agent session no longer loses or holds the facts of the pages it just synced.**

<!-- behavior-change: sync_facts_durable_job_13122 -->

### Fixed
- **Facts from a sync or connector run survive the process that ran it.** On a brain in classic mode, a sync inside `gbrain serve` (MCP `sync_brain` included) or autopilot, and a connector publish, now queue a durable `facts-absorb` job when a job worker or the PGLite drain will run it. A resident PGLite serve extracts them about 5 seconds later instead of at its next 10-minute check. Contributed by @DaCal90 (#13122).
- **Facts are no longer paid for and then dropped when a sync ends first.** Without a job worker, a sync inside `gbrain serve` still extracts in that process. The result was refused with `LockStolenError` when the model answered after the sync had released its checkout; it is now saved. Closing the session mid-extraction leaves those pages pending instead of held, so the next `gbrain dream` or job worker queues them again.
- **An ordinary shutdown no longer needs a manual `gbrain jobs retry`.** A model call that our own shutdown interrupts is retried once, counted against the page's failure budget. A stopping job worker gives a running call 20 seconds to finish before it cancels it. A second interruption, a `kill -9` during the call, or a provider batch that may still apply is held as before.
- **A waiting fact job keeps to the page it was queued for.** If the page's text, visibility or fact filter changes before the job runs, the job is skipped and the newer one extracts the page, so a private note's facts are not saved as world-visible by an older job. A job a remote caller queued now also compares facts with that caller's access, so it never matches a private fact the caller cannot read.
- **A provider error that wraps an abort counts as an aborted paid call.** It no longer defers for free, which let background reconciliation repeat the call without a limit.
- **`gbrain jobs retry` finds a held page after a tag or timeline edit,** including when the edit came before the first attempt or between two failed retries.
- **Receipt checks before a retry are stricter.** A page waiting on a running managed facts write keeps its write authority, an explicit `extract_facts` run only settles the revision it extracted, and a receipt under either the page's or the job's request id is found.
