---
important: data-loss
---
**A backup now brings back what it used to leave behind, and `gbrain backup create` tells you when it can't be restored.**

### Fixed
- After `gbrain backup restore`, a source keeps what you decided about it. A read-only mirror stays read-only, so a save no longer writes into its folder. A source that is canonical in Git stays so. Shared-skills opt-outs, guest and trust settings, pull strategy and precedence come back too. The restore names every setting it still leaves out. **If you restored a backup before this version, set them again:** `gbrain sources mirror-readonly <source>`, `gbrain sources shared-skills <source> off`, `gbrain sources canonical <source> --to git`. `.gbrain/restore-detached.json` lists what each source had.
- The backup now holds your own schema packs, so your page types work on the new computer.
- It also holds the notes folder of a brain set up with `init --db-only` and `import`, which was left out without a word.
- A save that was accepted but not finished when the backup was made is no longer lost silently. The restore names it and keeps its text. It leaves the text out when something you purged after the backup may have been in it.
- The backup names the secret store key and redacted originals that aren't in it.
- `gbrain migrate --to postgres` works on a restored brain. It used to say that another process was moving the brain.
- The personal execution history records again after a restore.
- After a restore, automatic sync stays off until you turn it on. The restore and the commands that connect a folder or account now say so and name `gbrain sources set-sync <source> on`.
- If your Postgres address comes from `GBRAIN_DATABASE_URL`, `DATABASE_URL` or `~/.gbrain/.env`, every gbrain command uses that database. `gbrain backup create` looked only at `config.json`, copied the old local brain named there and said "Backup created". It now refuses and shows the `pg_dump` steps. **If you made backups this way, they don't hold the brain you use. Take a `pg_dump` now.**
- `gbrain backup restore` refuses a backup of a brain with an interrupted file change. `gbrain backup create` made such a backup without a word. It now says so, names `gbrain repair stuck-recovery`, and lists the reason under `restore_blockers` with `--json`. The backup is still written.
- If a refused backup is all you have left, [the guide](docs/guides/in-agent-setup.md#read-a-backup-that-a-restore-refuses) shows how to get your pages out of it.

Contributed by @DaCal90.

<!-- behavior-change: backup_create_env_database -->
<!-- behavior-change: backup_restore_owner_choices -->
