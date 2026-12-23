---
important: data-loss
---
**`gbrain backup create` no longer saves a brain you aren't using, and tells you when a backup can't be restored.**

### Fixed
- If your Postgres address comes from `GBRAIN_DATABASE_URL`, `DATABASE_URL` or `~/.gbrain/.env`, every gbrain command uses that database. `gbrain backup create` looked only at `config.json`, copied the old local brain named there and said "Backup created". It now refuses and shows the `pg_dump` steps. **If you made backups this way, they don't hold the brain you use. Take a `pg_dump` now.**
- `gbrain backup restore` refuses a backup of a brain with an interrupted file change. `gbrain backup create` made such a backup without a word. It now says so, names `gbrain repair stuck-recovery`, and lists the reason under `restore_blockers` with `--json`. The backup is still written.
- If a refused backup is all you have left, [the guide](docs/guides/in-agent-setup.md#read-a-backup-that-a-restore-refuses) shows how to get your pages out of it.

<!-- behavior-change: backup_create_env_database -->
