---
important: data-loss
---
**Classic sync no longer lets one file overwrite the page of another file that has the same page name, and it names the skipped file on every sync.**

### Fixed

- Two code files whose paths give one page name, such as `src/jobs-watch.ts` and `src/jobs/watch.ts`, no longer overwrite each other. The file that has the page keeps it. The other file is skipped with a warning that names both, and deleting it leaves the page alone. This also holds when a sparse checkout keeps the first file off disk. (#12522)
- Every classic sync now names each skipped file until it is imported, also when Git has nothing new, in its summary and as `slugCollisions` in `--json`. `gbrain doctor` lists them too. Rename one of the two files to index both. (#12522)
- A file renamed onto a page name that another file has is now held. Before, its text replaced the other file's page, or its page's timeline, takes, links and history moved into that unrelated page. Now both pages stay as they were, also through `gbrain sync --full`, and the renamed file's page moves at the first sync after the name is free. The hold is `rename_held` with reason `page_name_taken`, and it applies under `sync.holds=fail` too. (#12522)
- When the file that has a shared page name is renamed, the same classic sync now indexes the file it had skipped, for notes and code. When that file is deleted, the skipped file is held and named on every sync until the deleted page is purged, so bringing the deleted file back still restores its page. To index the skipped file sooner, rename it. Before, a skipped note had no page until `gbrain sync --full`, which gave it everything saved on the deleted page. If a note is already missing this way, rename it or run `gbrain sync --full` once. (#12509)
- On macOS and Linux, a file whose name contains a backslash, such as the `jobs\watch.ts` a bad unzip leaves beside `jobs/watch.ts`, is now treated as its own file. Importing, renaming or deleting it no longer replaces, moves or deletes the other file's page. (#12522)
- `gbrain sync --dry-run` on a managed source with such a pair now previews the collision that the real sync settles, instead of counting both files or refusing with `page_identity_changed`. Renaming the skipped file previews as an addition. (#12522)

Contributed by @DaCal90.
