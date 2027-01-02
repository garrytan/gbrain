---
kind: fix
---
When a page kept type, title or tags in its stored frontmatter from an older import, gbrain export copied those stale values into the exported file, and importing that file again could overwrite the page's real type, title or tags. Export now writes the page's own type, title and tags and leaves the stale reserved keys out of the file, so exporting a page and importing it again keeps them. Your other frontmatter keys are written as before.
