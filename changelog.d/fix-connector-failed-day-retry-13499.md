---
important: data-loss
---
**Retry Slack and iMessage days whose first import failed instead of dropping them once outside the lookback window (#13499).**

### Fixed
- Kept per-channel and per-chat `retry_days` in `src/core/slack/slack-source.ts` and `src/core/imessage/imessage-source.ts` for days that failed before any page existed and are not yet held, so later runs re-read them without deleting restored out-of-window pages or overwriting/deleting uncommitted working-tree files on public or private channels during retries (#13499). Uncommitted edits on an already-imported public channel page that later turns private are unchanged from `master` and tracked separately under the `isPrivate` deletion fix.
