**Code pages in a `gbrain export` come back as code when you import them.**

### Fixed

- Importing or syncing a `gbrain export` gives each code page its symbols, call edges and `code-def` and `code-refs` answers back. Code pages used to come back as plain Markdown pages, and `gbrain reindex-code` could not repair them. Importing the export again repairs code pages an earlier import stored as Markdown. The page text is stored as before, so the final newline and leading blank lines of the code are still dropped. A code page with a timeline, and code that contains gbrain's own timeline marker, still come back as Markdown. (Part of #12572)
