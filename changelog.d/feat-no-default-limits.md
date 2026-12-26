### Changed

- **A paid run you started and approved now goes to the end.** Until now GBrain stopped it at 1.5 times its own estimate, or at $5 when it had no estimate, although nobody had set that limit. That is gone for `gbrain embed`, `reindex`, `reindex-code`, `enrich`, `book-mirror`, `dream retriage`, `doctor --remediate`, `onboard --auto --yes` and `jobs submit enrich|subagent`. They still ask first and print the estimate. `--max-usd <usd>` still stops a run at your amount.
- **A model GBrain has no price for is no longer refused** in `gbrain enrich` and `gbrain onboard --auto --yes`. It is refused only when you set a limit, because GBrain can't count toward it.
- **What a run costs is easier to see.** If GBrain has no price for the model, it says so before you agree. While an approved run is going, it prints the cost so far at most every 10 seconds, and Ctrl-C stops it. For queued jobs, `gbrain jobs list --group <id>` shows the cost so far and `gbrain jobs cancel --group <id>` stops them; the command prints both when it queues them.

Limits on nightly and automatic work are unchanged. These amounts stay too: approved large pages, MCP `run_onboard`, jobs already in the queue, and the $5 of `reindex-code` when a running `gbrain serve` does the work, because your command can't show or stop what that costs.

### Known issues

GBrain's cost figures are estimates from its own price table, and three open errors make them too low. Your provider's bill is what counts:
- `gemini-3.8-flash` costs twice as much from January 1, 2027, and the table still has December's price (#13487).
- `gpt-5.5` costs more than the table says (#11993).
- For Chinese, Japanese and Korean text, some dream steps count too few tokens before a call (#12678).

<!-- behavior-change: no_default_limits_on_approved_runs -->
