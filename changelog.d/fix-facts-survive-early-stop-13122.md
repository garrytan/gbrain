---
important: data-loss
---
**A sync or connector run that stops early no longer loses the facts of the pages it saved.**

<!-- behavior-change: stopped_sync_keeps_facts_13122 -->

### Fixed
- **A stopped Slack or meetings sync keeps its facts.** When a rate limit, a refused login or `--timeout` stopped a run, the days and meetings it had already saved were never read for facts, and the next run skipped them as unchanged. For a day that had changed, the old facts were withdrawn too, so nothing was left. The run now queues what it saved before it ends. Contributed by @DaCal90 (#13122).
- **A `gbrain sync` that is stopped, killed or blocked keeps its facts.** The run that finishes the work now also reads the notes an earlier run had saved, once each. A sync that one failing file keeps from finishing reads the notes it did save.
- **After a kill, the next sync of the source queues what was saved,** even when no file changed, at most 50 pages a run. If the kill came between saving a changed day or meeting and withdrawing its old facts, that sync withdraws them first. `--no-extract`, `gbrain import` and a run that changes more than 50 pages still queue nothing.
- **Extraction that waits its turn follows your settings.** When no job worker runs, the syncing process extracts by itself. A page still waiting there is no longer sent after you switch extraction off, its facts are private when the page was made private in the meantime, and a failed read no longer has it paid for twice. A page deleted before its turn is not sent, and pages a closing process could not queue are read by a later sync.

Pages whose facts an earlier version already lost are not looked for, because they look the same as pages saved without extraction on purpose. Their facts come back when the page's text next changes.

Not fixed here: when a Slack channel is made private and its messages stay the same, the facts of its days are withdrawn and do not come back until the day's text changes. That was so before, and #13133 is about it. Also as before: a page changed back to a text whose facts were already extracted once is not read again by the sync itself, only by the background maintenance pass.
