---
important: security
---
<!-- behavior-change: backup_restore_acting_settings -->
**A restored backup starts without the settings that act on your machine.**

### Changed
- `gbrain backup restore` leaves out archived settings that should be chosen on the machine itself, on PGLite and on the Rust engine: commands, addresses, provider keys, pushes to an unverified repository, approvals given in advance and instructions for agents. It names each one, and the backup file still holds them. Settings that only limit something come back as archived, and so does every tool your own policy tool map gates. Values set on the restoring machine, such as an environment variable, are not touched.
- A restore no longer writes `.git` entries, folders that Git treats as a repository, `.env` files, `bunfig.toml`, `tsconfig.json` or `jsconfig.json`, because programs started in the restored folder take their settings from them. It names what it left out and lists restored files that agents, editors and shells read, such as `CLAUDE.md`.

### Fixed
- The restore record keeps long whole numbers and decimals such as `1.10` in a source's settings exactly as they were.

### Do this after a restore
- Look at the files the restore lists before you open the folder in an agent, an editor or a shell.
- Confirm your standing rules again. The rule pages are restored, but agents do not get a rule until you approve it, and `gbrain rules list` shows which ones wait.
- Approve your owner policy again. The page is restored, `gbrain policy show` prints it, and `gbrain policy accept` approves it. Until you do, a rule in it that denies something outright asks you instead.
- If you use always-loaded pages, look at them with `gbrain core list`, then run `gbrain config set memory.core.enabled true`.
- If you had turned on Apple Contacts changes, sending text to a decision model, or spending without a limit, turn them on again.
- Read the restore output and set again what you want on this machine, for example `gbrain config set provider_base_urls.openai <address>` if you use your own proxy.
- If you restored a backup with v0.60.881.0 or earlier, a source's atom extraction opt-out was lost. Turn extraction off again with `gbrain sources set-extract-atoms <id> off`.
