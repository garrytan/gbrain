**A `gbrain import` that could not read everything it was given now says so, and exported code pages come back as code.**

### Fixed

- `gbrain import` refuses a `gbrain export` directory whose `.gbrain-export-status` is not complete, before it reads a page, and names the fix (export again into a fresh directory). It used to import the pages a failed export had managed to write, report success and exit 0. A plain-directory source sync and its dry run refuse it too. A complete export, a folder without the status file and a single-file import are unchanged. (#12504)
- A folder or path `gbrain import` cannot read is now a failed path of the run. The command exits 1 with `status: "partial"` and lists it in `failures`, a Git import leaves `sync.last_commit` where it was, and a plain-directory source is not stamped synced. It used to exit 0 with no errors, and the skipped files were never imported once the permission was back. Folders the import leaves out anyway (`node_modules`, dot folders, `--exclude`) do not count. (#12813)
- Importing or syncing a `gbrain export` restores each code page as code, with its exact text, symbols, call edges, `code-def` and `code-refs` answers, tags and frontmatter. Code pages used to come back as Markdown, and `gbrain reindex-code` could not repair them. Importing the export again repairs code pages an earlier import stored as Markdown. (#12572)
