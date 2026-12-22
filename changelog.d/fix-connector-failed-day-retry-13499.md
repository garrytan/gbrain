---
important: data-loss
---
**Retry Slack and iMessage days whose first import failed instead of dropping them once outside the lookback window (#13499).**

### Fixed
- Kept per-channel and per-chat `retry_days` in `src/core/slack/slack-source.ts` and `src/core/imessage/imessage-source.ts` for days that failed before any page existed and are not yet held, so later runs re-read them until imported or held after three failures, without deleting restored out-of-window pages or overwriting/deleting uncommitted working-tree files (#13499).
