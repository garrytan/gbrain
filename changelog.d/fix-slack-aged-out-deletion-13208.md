**Never auto-delete emptied Slack day pages; hide them as private and report the explicit delete command (#13208).**

### Fixed
- Stopped `src/core/slack/slack-source.ts` from automatically deleting Slack day pages when Slack returns no messages for a previously synced day, preventing aged-out days (free-tier, custom, or Slack Connect retention) from ever being lost. Emptied days are now kept in the database for the brain owner, hidden from other readers as `visibility: private` (retiring their extracted facts and removing any Git checkout copy), and reported in `slackKeptUnverified`, stderr, and `printSyncResult` with `gbrain delete <slug> --source <id>` (including `--brain <id>` on non-default brains) (#13208).
