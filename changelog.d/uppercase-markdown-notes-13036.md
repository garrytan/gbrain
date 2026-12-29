---
important: data-loss
---
**Notes whose file ends in `.MD` or `.MDX` are synced like every other note.**

### Fixed
- Sync skipped a file whose Markdown extension has a capital letter. Renaming `plan.md` to `plan.MD` looked like a deletion, so sync deleted the page, and 72 hours later the purge removed what was saved only on that page, such as takes. gbrain now reads these files, and a rename keeps the page with everything on it. Contributed by @DaCal90 (#13036).
- `.MD` files that were skipped before now get a page. On a brain where gbrain manages the checkout, the next `gbrain sync` adds them. On other sources a file is added when it changes, or all of them with `gbrain sync --full`.
- A page that a rename already deleted comes back that way with what was saved on it, unless the purge has removed it.
- With both `plan.md` and `plan.MD` in one folder, the page stays with the file it has.
