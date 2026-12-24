**Frontmatter repair now shows every line it would change and leaves your file alone until you agree.**

### Changed

- `gbrain repair frontmatter` no longer calls a change to a line you wrote "safe". The default preview prints each such change in full and leaves the file alone. To agree, run the preview with `--include-ambiguous` and apply the command it prints. It also names every header value of the saved page that the import would change, and shows the lines a new closing `---` would move into the page text. Before, the default mode also selected quoted values, null bytes and nested quotes.
- `gbrain frontmatter validate --fix` shows the lines it would change and writes nothing. Add `--yes` to write them. Until then it exits 1. Scripts that ran `--fix` alone need `--yes`.

### Fixed

- `gbrain frontmatter validate --fix` no longer removes the line after an empty `slug:`, and leaves a file that isn't valid UTF-8 as it is.
- Repair diffs print control characters as `\x1b` and the like, so a terminal shows every line.

<!-- behavior-change: frontmatter_repair_asks_first -->
