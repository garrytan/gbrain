---
important: security
---
**`gbrain repair private-labels` checks its preview's page counts more thoroughly, and refuses when it can't.**

### Fixed
- The preview of `gbrain repair private-labels` applies the remote read rules in full when it counts the pages its window
  affects besides the listed ones (`details.dependents`), pages in other sources included. If an approved preview no longer
  matches that count, `--apply` refuses with `preview_changed` and you preview again.
- When the database login can't read every row the count needs, the preview and the apply refuse with `permission_denied`
  and name the tables. The login that owns the gbrain tables is not affected.
<!-- behavior-change: private_labels_preview_count_gbra2096 -->
