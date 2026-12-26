### Changed

- **A paid run you started and approved now goes to the end.** Until now GBrain stopped it at 1.5 times its own estimate, or at $5 when it had no estimate, although nobody had set that limit. That is gone for `gbrain embed`, `reindex`, `reindex-code`, `enrich`, `book-mirror`, `dream retriage`, `doctor --remediate`, `onboard --auto --yes` and `jobs submit enrich|subagent`. They still ask first and print the estimate. `--max-usd <usd>` still stops a run at your amount.
- **A model GBrain has no price for is no longer refused** in `gbrain enrich` and `gbrain onboard --auto --yes`. It is refused only when you set a limit, because GBrain can't count toward it.
- **What a run costs is easier to see.** If GBrain has no price for the model, it says so before you agree. While an approved run is going, it prints the cost so far at most every 10 seconds, and Ctrl-C stops it. For queued jobs, `gbrain jobs list --group <id>` shows the cost so far and `gbrain jobs cancel --group <id>` stops them; the command prints both when it queues them.

Limits on nightly and automatic work are unchanged. These amounts stay too: approved large pages, MCP `run_onboard`, jobs already in the queue, and the $5 of `reindex-code` when a running `gbrain serve` does the work, because your command can't show or stop what that costs.

<!-- behavior-change: no_default_limits_on_approved_runs -->
