---
important: data-loss
---
**gbrain no longer overwrites a page you saved while one of its own maintenance commands was working on it.**

### Fixed

- On a brain without the managed writer, a few commands read a page, change something small about it and save the whole page again. If you or your agent saved the page in between, they put the older text back and reported success. Now your newer version stays.
- `gbrain reindex --markdown` skips such a page and names it. The next run picks it up.
- `gbrain quarantine clear` stops with `revision_conflict` and writes nothing; run it again. `gbrain quarantine scan --apply` lists the page under "Not re-checked".
- The nightly checks of quotes and sources in reflections and patterns leave the page alone until the next night.
- When gbrain creates a page for a person or company it found in a note, a page you created at that moment stays, and the mention is added to it.
- Managed brains already refused these writes. Text an older version replaced may still be in the page's earlier versions, which `gbrain history <slug>` lists.
