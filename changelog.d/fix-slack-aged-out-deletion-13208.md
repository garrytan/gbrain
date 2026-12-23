**Never auto-delete emptied Slack day pages; keep them as they were and print the delete command (#13208).**

### Fixed
- Stopped `src/core/slack/slack-source.ts` from automatically deleting Slack day pages when Slack returns no messages for a previously synced day, so days that aged out under free-tier, custom, or Slack Connect retention are never auto-deleted. Emptied days keep their page, facts, and Git copy as they were and are reported in `slackKeptUnverified`, stderr, and `printSyncResult` with `gbrain delete <slug> --source <id> [--brain <id>] --expected-revision <rev>` for a 72-hour soft delete (#13208).
