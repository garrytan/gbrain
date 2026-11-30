**gbrain propose now ranks up to five jobs by the minutes each could save you, shows the arithmetic, and lets you take one with `gbrain propose accept 1`.**

<!-- behavior-change: propose_ranked_estimates_gst4184 -->

### Added
- Every proposed job carries an estimate: units counted in your brain times a stated minutes-per-unit assumption (3 minutes per owed thread, 4 per person waiting, 8 per upcoming meeting, 15 seconds per bulk thread, 3 per repeated question), printed with its arithmetic and never totalled. Dollars appear only from your own rate (`value.hourly_usd`, or `--hourly-usd` for one run).
- Jobs rank by estimated minutes in the next 7 days; at most five are shown and the rest are listed by signal and count.
- `gbrain propose accept <rank> --expect <signal>` takes the job you read in the last list, and refuses with `propose_list_changed` or `propose_list_stale` when the list moved or is older than 3 days. The first accept keeps the estimate you saw.
- Accept prints a read-only first unit of work (the three oldest owed threads, the next meeting to prep, and so on); MCP `propose_decide` returns the same brief, as page refs only.
- `gbrain propose status` shows each accepted job's estimate, progress measured on its own pages (loops closed as done, prep pages linked), and actions agents logged with approval rule `propose:<signal>`.
- `--examples` adds up to three cleaned page titles per job on the owner's terminal; MCP never returns titles.
- Settings: `propose.minutes_per_unit.<signal>`, `propose.signals.off` and `value.hourly_usd`; an out-of-range stored value is ignored with a `propose_config_ignored` notice.

### Changed
- The `propose_jobs` result is version 2 and keeps every version 1 field. An empty result carries `empty.fix` with the next step.
- A job from archived conversations can reach the first-session suggestion before a Google sync; mail and calendar jobs still wait for one.
