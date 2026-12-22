**Preserve aged-out Slack day pages while still deleting provably emptied days (#13208).**

### Fixed
- Required at least one earlier non-placeholder message in the channel (checked from fetched history or a lazy `conversations.history` probe before the day's midnight) before deleting an emptied Slack day page in `src/core/slack/slack-source.ts`, so days emptied upstream inside `lookbackDays` (including the first day of the window and content-held pages) delete cleanly while aged-out days (including custom retention shorter than `lookbackDays`, old deleted-message placeholders, and restored held days) are kept, reported in `slackKeptUnverified`, and printed with `gbrain delete <slug> --source <id>` (#13208).
