**When you discard uncommitted text that a sync already read, the next sync brings the page back to the committed text.**

### Fixed
- `gbrain sync` answered `up_to_date` after `git checkout` or `git reset` had thrown away an edit an earlier sync had imported, so the brain kept text that was in no file and no commit, and a page whose file came back stayed gone. The next sync now imports those files again (#12483). A page that was changed in the brain since then is left alone.
- If a file that was never committed is gone, its page stays, because it may be the only copy. Sync names it once with the command that removes it.
- This covers what syncs read from this version on. For older drafts, run `gbrain sync --full` once.

Contributed by @DaCal90 (#12483).

<!-- behavior-change: sync_follows_discarded_text_12483 -->
