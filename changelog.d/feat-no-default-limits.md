### Changed

- **A paid run you started and approved now goes to the end.** Until now GBrain stopped it at 1.5 times its own estimate, or at $5 when it had no estimate, although nobody had set that limit. That is gone for `gbrain embed`, `reindex`, `reindex-code`, `enrich`, `book-mirror`, `dream retriage`, `doctor --remediate`, `onboard --auto --yes` and `jobs submit enrich|subagent`. They still ask first and print the estimate. `--max-usd <usd>` still stops a run at your amount.
- **A model GBrain has no price for is no longer refused** in `gbrain enrich` and `gbrain onboard --auto --yes`. It is refused only when you set a limit, because GBrain can't count toward it.

Limits on nightly and automatic work are unchanged. So are the amounts of approved large pages, of MCP `run_onboard`, and of jobs already in the queue.

<!-- behavior-change: no_default_limits_on_approved_runs -->
