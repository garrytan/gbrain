**The backup notice comes once per OpenClaw chat instead of with every question.**
<!-- behavior-change: openclaw_backup_notice_once -->

### Fixed
- On OpenClaw, GBrain's notice that sources have no verified backup came with every question of a chat, on PGLite and on Postgres. It now comes once per chat, and again only when other sources need a backup or a solved problem returns.

### Known limits
- After an OpenClaw gateway restart the notice comes once more in each chat.
