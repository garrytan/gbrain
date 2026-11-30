**Agent policy enforcement now fails closed where it used to fail open: a broken enforcement record, an unreadable budget, a queued purge job and a page restored mid-purge.**

### Fixed
- A stored enforcement mode that no longer verifies is reported as `policy_upgrade_reapproval` (in `policy_check`, `gbrain policy status` and `gbrain doctor`) instead of reading as advisory; a stored `enforced` mode stays enforced and every outside action asks until you run `gbrain policy enforce <mode>` again.
- In `enforced` mode a day, week or month budget gbrain cannot read answers ask, even when a merchant rule would allow the spend without approval.
- `gbrain jobs submit purge` from an agent session with a cutoff inside the 72-hour restore window waits for your approval like `gbrain pages purge-deleted`, and the job purges only the pages you approved. It is queued as a `purge-approved` job, so a worker started by an older gbrain leaves it waiting instead of purging every eligible page. An agent session can't replay a purge job with new data, or one whose cutoff is inside the restore window; it submits the purge again and asks.
- An approved purge skips a page that was restored and deleted again before the purge ran, and a page soft-deleted while the purge was running.
- A claimed approval answers a retry with the same `request_id` only within 10 minutes of its use.

### Added
- `policy_reserve` takes `dispatch: true` for a spend that runs right after the answer: the hold counts until `log_action` settles it instead of expiring after 24 hours, so a purchase whose result was lost stays in the budget.

<!-- behavior-change: policy_fail_closed_gst4183 -->
