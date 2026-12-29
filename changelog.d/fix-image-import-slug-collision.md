---
bump: patch
---

**Importing an image no longer silently overwrites a different file's page at the same slug.**

### Fixed

- `gbrain import` of an image now skips with a slug collision, instead of overwriting, when a different live file already owns that slug: a Markdown page saved as `<slug>.md`, or a case-only image sibling on a case-sensitive filesystem. Before, the image import replaced that page's body, type and source path and still reported `imported`, so the other file's content was lost without a warning. Markdown and code imports already skipped this case; image import now matches them, keeping the file that was there and naming both paths. Contributed by @Barack-zero-to-one.

<!-- behavior-change: image_import_slug_collision -->
