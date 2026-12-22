---
important: data-loss
---
**Classic sync no longer overwrites an unchanged page when a file moves between two sources of one repository, or when two code files share a page slug.**

### Fixed

- Moving a file from one classic source's folder into another's now adds it to the second source. Before, an unchanged page there whose source path matched the file's old Git path was renamed and given the moved file's text. Moves inside one source still keep their page. (#12406)
- Two code files whose paths flatten to one slug, such as `src/jobs-watch.ts` and `src/jobs/watch.ts`, no longer overwrite each other. The file that already holds the page keeps it, the other is skipped with a warning naming both paths, and deleting the skipped file leaves the page alone. This also holds when a sparse checkout keeps the holder off disk. Rename the skipped file to index both. (#12522)
- Renaming a file onto a page name another file already holds no longer moves the old page's timeline, links and history into that unrelated page. The old page keeps its own records, and the warning names both files. `gbrain sync --full` still removes that page, as for any page whose file is gone, and it can be restored for 72 hours. (#12522)
- On macOS and Linux, a file whose name contains a backslash, such as the `jobs\watch.ts` a bad unzip leaves beside `jobs/watch.ts`, is now treated as its own file. Importing, renaming or deleting it no longer replaces, moves or deletes the other file's page. (#12522)
- `gbrain sync --dry-run` on a managed source with such a pair now previews the collision that the real sync settles, instead of counting both files or refusing with `page_identity_changed`. Renaming the skipped file previews as an addition. (#12522)

Contributed by @DaCal90.
