**On the opt-in Rust engine a restored brain no longer replaces the backups of the machine it came from, and purging a private page leaves other people's files alone.**

### Fixed
- With `"engine": "rust-next"`, a brain that was made with `gbrain-engine restore` refuses to write its backup over one from another machine (`backup_of_another_machine`). Before, it could replace a newer one, and private pages saved in between were then in no backup.
- When you purge or delete a private page and Git has somebody else's file of the same name, that file now stays in Git and becomes a page. The answer to a purge names it. Before, a purge took it out of the newest commit.
- Purging a page no longer keeps a different, deleted page from being restored when both were made from one template.
- A backup that is written to a link now goes to the file that the link leads to.

### Changed
- `gbrain-engine backup` names the sources whose commits are only on this machine, and `gbrain-engine restore` says that the restored brain needs a backup file of its own.

Contributed by @DaCal90. Nothing changes for other brains.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these commands differently -->
