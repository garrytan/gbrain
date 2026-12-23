**Private pages can be kept in a Git repository of their own.**

<!-- behavior-change: private_source_commits_295631 -->
<!-- behavior-change: private_page_second_copy_refused_295631 -->

### Added
- `gbrain sources set-private <id> --to <owner|member>` marks a source as one person's private repository. On a source where Git is canonical, private pages there now get a file and a commit like any other page. Before, they were kept in the database only. `--dry-run` shows the change, and `--off` turns it off again.
- `gbrain sources canonical <id> --to git` adds files for private pages that were saved before the source became private.

### Fixed
- Over MCP, an agent could read a private page in one source and save it back without naming the source. That made a second, open page with the same name in the shared source. `put_page`, `put_pages`, `capture` and `begin_page_upload` now refuse and name the source, also when the page was renamed and is saved under its old name, but only when the caller can read the private page itself.
