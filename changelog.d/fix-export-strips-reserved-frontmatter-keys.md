**Export writes a page's current type, title and tags, not stale ones left in old frontmatter, so a page keeps them when its exported file is imported again.**

### Fixed
- `gbrain export` copied `type`, `title` or `tags` straight from a page's stored frontmatter when an older import had left them there, so the exported file could disagree with the page and, on re-import, overwrite the page's real type, title or tags with the stale values (#6454). Export now drops those reserved keys and writes the page's own columns, the way every other render already does. Other frontmatter keys are untouched.

Contributed by @Barack-zero-to-one.

<!-- behavior-change: export_strips_reserved_frontmatter_keys -->
