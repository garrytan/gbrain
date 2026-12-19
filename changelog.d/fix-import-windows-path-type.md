**On Windows, `gbrain import` and a first full sync now type `people/` and `companies/` pages as person and company instead of note.**

### Fixed
- Frontmatter inference matches folder rules such as `people/` against the page's path, but on Windows the import passes that path with `\`. No rule matched, so every page without frontmatter fell to the catch-all `note` type. The path is now read with `/` before the rules are checked, so Windows imports get the same type, date, title and tags as on macOS and Linux.
