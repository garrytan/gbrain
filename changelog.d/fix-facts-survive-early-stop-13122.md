---
important: data-loss
---
**A sync or connector run that stops early no longer loses the facts of the pages it saved.**

<!-- behavior-change: stopped_sync_keeps_facts_13122 -->

### Fixed
- **A stopped Slack or meetings sync keeps its facts.** When a rate limit, a refused login or `--timeout` stopped a run, the days and meetings it had already saved were never read for facts, and the next run skipped them as unchanged. For a day that had changed, the old facts were withdrawn too, so nothing was left. The run now queues what it saved before it ends. Contributed by @DaCal90 (#13122).
- **A `gbrain sync` that is stopped, killed or blocked keeps its facts.** The run that finishes the work now also reads the notes an earlier run had saved, once each. A sync that one failing file keeps from finishing reads the notes it did save.
- **Pages waiting for extraction no longer need `gbrain dream`.** The next sync of the source queues them, even when no file changed, at most 50 pages a run. `--no-extract`, `gbrain import` and a run that changes more than 50 pages still queue nothing.

Pages whose facts an earlier version already lost are not looked for, because they look the same as pages saved without extraction on purpose. Their facts come back when the page's text next changes.
