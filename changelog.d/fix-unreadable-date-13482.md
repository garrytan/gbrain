---
bump: patch
---
**Commands that pay for a date range stop when they can't read the date, instead of paying for everything.**

### Fixed
- `gbrain chronicle-backfill --dated-since "last week" --yes` queued every meeting, conversation and calendar page for a paid extraction, because the date was quietly dropped. An impossible date such as `2026-13-45` did the same, and so did a blank `--dated-since` or `--since`, which is what a script passes when its variable isn't set. The command now stops before it queues anything, also in a dry run, and shows a date that works.
- `gbrain dream --phase synthesize` dropped a blank or missing `--date`, `--from` or `--to` and took every transcript. An impossible date was compared as text, so `--to 2026-13-45` took every transcript of 2026. Both are refused.
- `gbrain extract-conversation-facts --since` with a blank or missing date read every conversation. It is refused.
- An `extract-conversation-facts` job with a `sinceIso` that can't be read ran without a date. It is refused when it is queued. One that an older version already queued stops before it calls a model.
- A date without a year, such as `March 1`, is refused by `chronicle-backfill`, `extract-conversation-facts` and the job. It was read as a date in 2001, so nearly everything counted as newer.

### Added
- `--since` and `--dated-since` of `chronicle-backfill`, `--since` of `extract-conversation-facts` and `sinceIso` also take an age such as `7d`. Dates that worked before, such as `March 1, 2026` or `chronicle-backfill --since yesterday`, still work.

### To take advantage
Nothing to do after upgrading. Pages that an earlier `chronicle-backfill` queued by mistake and that haven't run yet are still waiting; `gbrain doctor` counts them under `auto_chronicle`.

<!-- behavior-change: unreadable_date_paid_runs_13482 -->
