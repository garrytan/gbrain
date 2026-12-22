**Code pages in a `gbrain export` come back as code when you import them.**

### Fixed

- Importing or syncing a `gbrain export` gives each code page its symbols, call edges and `code-def` and `code-refs` answers back. Code pages used to come back as plain Markdown pages, and `gbrain reindex-code` could not repair them. The page text is stored as before, so the final newline and leading blank lines of the code are still dropped. These still come back as Markdown: a code page with a timeline or a facts or takes table, and code that contains gbrain's own timeline marker. A code page an earlier import already stored as Markdown becomes code when its code changes, or when you delete the page and import the export again. (Part of #12572)
- A code page you purged no longer comes back when you import an export made before the purge. This covers purges from this version on. For a code page purged earlier, purge it again if an old export brings it back.
